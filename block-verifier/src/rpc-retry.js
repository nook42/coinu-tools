// block-verifier/src/rpc-retry.js
// 便 RPCRETRY（2026-12-07）: RPC の読み取りが一時的に失敗したとき（HTTP 429・5xx・タイムアウト・接続の切断）、
// 待ち時間を伸ばしながら決まった回数だけ読み直す。上限を超えたら RpcRetryExhaustedError を投げる。
//
// 🔴 この層が守ること:
//   - 再試行するのは「読み取り」の一時的な失敗だけ。送信（eth_sendRawTransaction 等）は再試行しない。
//     この検証ツールは読み取りしか打たないが、念のため送信系のメソッドは通さない。
//   - データの不一致・正常な空の応答・revert・「ログが多すぎる／範囲が広すぎる」の範囲エラー・
//     プランで固定の getLogs の幅の上限（Alchemy 無料プラン）は再試行しない。元のエラーのまま上へ返す
//     （範囲を割る既存の動作と「ノードの制限」の分類を壊さない）。
//   - 採点・照合の結果は変えない。成功すれば同じ応答、失敗すれば元のエラーか RpcRetryExhaustedError。
//   - 元の RPC の URL（API キーを含みうる）をメッセージに入れない。
//   - 🔴 「RPC の失敗」の印は外から作れない（2026-12-07 版 28 の見直し）。文字列から印を読むときは、
//     この実行の中で生まれた乱数（RPC_RETRY_MARK）を含むものだけを認める。運営が R2 の値やエラーに
//     決まった文言を仕込んで、データの不一致の FAIL を「RPC の失敗」の SKIP（partial）へすり替えることを防ぐ。

import { randomBytes } from 'node:crypto';

export const RPC_RETRY_EXHAUSTED = 'rpc_retry_exhausted';
// 実行ごとの乱数。運営は前もって知りえないので、R2・チェーンから来た文字列はこの印を含められない。
const RPC_RETRY_MARK = `${RPC_RETRY_EXHAUSTED}#${randomBytes(16).toString('hex')}: gave up`;

// 1つの読み取りの再試行は最大 5 回（待ち 1・2・4・8・16 秒＝約 31 秒）。
// 実行全体で待つ時間の合計には 10 分の上限を置く（どの読み取りも失敗が続くときに延々と待たない）。
export const RPC_RETRY_DEFAULTS = Object.freeze({
  maxRetries: 5,
  baseDelayMs: 1000,
  maxDelayMs: 16000,
  totalWaitCapMs: 600000,
  noticeIntervalMs: 8000,
});

const TRANSIENT_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
// 接続の切断・時間切れ。URL の綴り・名前解決・接続拒否・証明書は設定の誤りなので再試行しない。
const RETRY_NETWORK_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
const NO_RETRY_NETWORK_CODES = new Set([
  'ENOTFOUND', 'ECONNREFUSED', 'ERR_INVALID_URL', 'ERR_INVALID_PROTOCOL',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
// JSON-RPC の本文で返る混雑の断り（HTTP 200 や 4xx で返す提供元がある）。
// 「ログが多すぎる」型の -32005（query returned more than N results）は範囲エラーなので含めない。
const RATE_LIMIT_MESSAGE = /\b(?:rate.?limit(?:ed)?|too many requests|throttl(?:ed|ing)|request limit|exceeded .*(?:capacity|requests per|compute units)|capacity exceeded)\b/i;
const RANGE_MESSAGE = /\b(?:logs?|results?|range|blocks?)\b/i;
const WRITE_METHODS = new Set(['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'personal_sign']);

function causeChain(error) {
  const out = [];
  const seen = new Set();
  for (let e = error; e && typeof e === 'object' && !seen.has(e); e = e.cause) {
    seen.add(e);
    out.push(e);
  }
  return out;
}

// 一時的な失敗なら { kind, status?, retryAfterMs? }、それ以外は null。応答の構造だけで分類する。
export function transientRpcFailure(error) {
  const chain = causeChain(error);
  if (chain.some((e) => e instanceof RpcRetryExhaustedError)) return null;
  for (const e of chain) {
    const code = typeof e.code === 'string' ? e.code : null;
    if (code && NO_RETRY_NETWORK_CODES.has(code)) return null;
  }
  for (const e of chain) {
    const status = e.status ?? e.statusCode;
    if (Number.isInteger(status)) {
      if (TRANSIENT_HTTP_STATUS.has(status)) {
        let retryAfterMs = null;
        const header = e.headers?.get?.('Retry-After');
        if (typeof header === 'string' && /^\d+$/.test(header.trim())) retryAfterMs = Number(header.trim()) * 1000;
        return { kind: 'http', status, retryAfterMs };
      }
      // 400・403・413 等はプラン・範囲・認証の断り。再試行しない。
      if (e.name === 'HttpRequestError') return null;
    }
  }
  for (const e of chain) {
    if (e.name === 'TimeoutError') return { kind: 'timeout' };
    const code = typeof e.code === 'string' ? e.code : null;
    if (code && RETRY_NETWORK_CODES.has(code)) return { kind: 'network' };
  }
  // 応答が返らなかった HttpRequestError（status なし）は接続の失敗。
  if (chain.some((e) => e.name === 'HttpRequestError' && !Number.isInteger(e.status))) return { kind: 'network' };
  // JSON-RPC の本文の混雑の断り（-32005）。viem の RpcRequestError は本文の message を details に持つ。
  for (const e of chain) {
    if (e.code !== -32005) continue;
    const message = `${typeof e.details === 'string' ? e.details : ''} ${typeof e.message === 'string' ? e.message : ''}`;
    if (RATE_LIMIT_MESSAGE.test(message) && !RANGE_MESSAGE.test(message.replace(RATE_LIMIT_MESSAGE, ''))) {
      return { kind: 'rate_limit' };
    }
  }
  return null;
}

export class RpcRetryExhaustedError extends Error {
  constructor(cause, { attempts, kind, status, waitedMs } = {}) {
    const what = kind === 'http' && status ? `HTTP ${status}` : (kind ?? 'transient failure');
    super(`${RPC_RETRY_MARK} after ${attempts} attempts (${what})`, cause ? { cause } : undefined);
    this.name = 'RpcRetryExhaustedError';
    this.code = RPC_RETRY_EXHAUSTED;
    this.attempts = attempts;
    this.kind = kind;
    this.status = status;
    this.waitedMs = waitedMs;
  }
}

// cause の鎖（と、メッセージに残った印）から、再試行の上限を超えた失敗かを見る。
// 文字列の印は、この実行の乱数を含むもの（RPC_RETRY_MARK）だけを認める（外から作れない）。
export function isRpcRetryExhausted(error) {
  if (typeof error === 'string') return error.includes(RPC_RETRY_MARK);
  return causeChain(error).some((e) => e instanceof RpcRetryExhaustedError
    || (typeof e.message === 'string' && e.message.includes(RPC_RETRY_MARK)));
}

export function rpcRetryExhaustedDetail(error) {
  return causeChain(error).find((e) => e instanceof RpcRetryExhaustedError) ?? null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 再試行の制御。1つの chain につき1つ作り、読み取りごとに run() を通す。
// onNotice({ attempt, max, waitMs }) は混雑中の知らせ。間引いて呼ぶ（noticeIntervalMs ごとに最大1回）。
export function createRpcRetry({
  maxRetries = RPC_RETRY_DEFAULTS.maxRetries,
  baseDelayMs = RPC_RETRY_DEFAULTS.baseDelayMs,
  maxDelayMs = RPC_RETRY_DEFAULTS.maxDelayMs,
  totalWaitCapMs = RPC_RETRY_DEFAULTS.totalWaitCapMs,
  noticeIntervalMs = RPC_RETRY_DEFAULTS.noticeIntervalMs,
  sleep = defaultSleep,
  now = () => Date.now(),
  random = Math.random,
  onNotice = null,
} = {}) {
  const stats = { retries: 0, recovered: 0, exhausted: 0, waitedMs: 0, lastKind: null, lastStatus: null };
  let lastNoticeAt = -Infinity;

  async function run(fn, { noRetry = false } = {}) {
    let attempt = 0;
    let waited = 0;
    for (;;) {
      try {
        const value = await fn();
        if (attempt > 0) stats.recovered++;
        return value;
      } catch (error) {
        const failure = noRetry ? null : transientRpcFailure(error);
        if (!failure) throw error;
        stats.lastKind = failure.kind;
        stats.lastStatus = failure.status ?? null;
        if (attempt >= maxRetries || stats.waitedMs >= totalWaitCapMs) {
          stats.exhausted++;
          throw new RpcRetryExhaustedError(error, { attempts: attempt + 1, kind: failure.kind, status: failure.status, waitedMs: waited });
        }
        // 待ちは 1・2・4・8・16 秒（±20% のばらつき）。サーバーが Retry-After を返せばそれに合わせる（上限 maxDelayMs）。
        let delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        delay = Math.round(delay * (0.8 + 0.4 * random()));
        if (failure.retryAfterMs != null) delay = Math.min(maxDelayMs, Math.max(delay, failure.retryAfterMs));
        delay = Math.min(delay, Math.max(0, totalWaitCapMs - stats.waitedMs));
        attempt++;
        stats.retries++;
        stats.waitedMs += delay;
        waited += delay;
        if (onNotice && now() - lastNoticeAt >= noticeIntervalMs) {
          lastNoticeAt = now();
          try { onNotice({ attempt, max: maxRetries, waitMs: delay, kind: failure.kind, status: failure.status ?? null }); } catch { /* 表示の失敗で読み取りを止めない */ }
        }
        await sleep(delay);
      }
    }
  }

  return { run, stats };
}

// viem の transport を包む。client.request(args, { retryCount: 0 }) を明示した呼び出し
// （読み取りの予算を数えるログ探索など）は、再試行しないで元のエラーを返す。
// 内側の transport の再試行は切り、この層だけが再試行する（回数が掛け算にならない）。
export function withRpcRetryTransport(innerTransport, retry) {
  return (params) => {
    const inner = innerTransport(params);
    return {
      config: { ...inner.config, retryCount: 0 },
      value: inner.value,
      request: (args, options = {}) => {
        if (WRITE_METHODS.has(args?.method)) return inner.request(args, { ...options, retryCount: 0 });
        return retry.run(() => inner.request(args, { ...options, retryCount: 0 }), { noRetry: options.retryCount === 0 });
      },
    };
  };
}
