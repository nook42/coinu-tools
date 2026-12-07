// 便 RPCRETRY（2026-12-07）: RPC の読み取りが一時的に失敗したとき（HTTP 429・5xx・タイムアウト・接続の切断）、
// 待ち時間を伸ばして決まった回数だけ読み直し、上限を超えたら「データの不一致ではなく RPC の失敗」と示す。
// 外部通信なし（fetch をプロセス内で差し替える）・.env を読まない・待ちは差し替えた sleep で飛ばす。
import assert from 'node:assert/strict';
import { createChain } from '../src/chain.js';
import { conciseRpcText } from '../src/archive.js';
import { t as makeTranslator, SUPPORTED_LANGS } from '../src/i18n.js';
import { createReport, messageId, verificationCoverage, rpcUnavailableStop } from '../src/report.js';
import { categorize, EXIT_CODE_OF } from '../src/index.js';
import {
  createRpcRetry, transientRpcFailure, isRpcRetryExhausted, RpcRetryExhaustedError, RPC_RETRY_DEFAULTS,
} from '../src/rpc-retry.js';

let assertions = 0;
const eq = (a, b, label) => { assert.deepEqual(a, b, label); assertions++; };
const ok = (a, label) => { assert.ok(a, label); assertions++; };

const URL_SECRET = 'https://mainnet.example/v2/SECRET-API-KEY-1234';
const originalFetch = globalThis.fetch;

// ---------------------------------------------------------------
// fetch の差し替え: responses[i] を i 回目の呼び出しに返す（足りない分は最後の応答）
// ---------------------------------------------------------------
function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
const OK_CHAIN_ID = () => json(200, { jsonrpc: '2.0', id: 1, result: '0x7a69' }); // 31337
function installFetch(script) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method: body.method });
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    if (step instanceof Error) throw step;
    const response = typeof step === 'function' ? step(body) : step;
    return response.clone ? response.clone() : response;
  };
  return calls;
}
function makeChain({ retry = {}, ui = null } = {}) {
  const sleeps = [];
  const chain = createChain(
    { chainIdExpected: 31337, contracts: {}, rpcUrls: [URL_SECRET] },
    ui, null,
    { rpcRetry: { sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, ...retry } },
  );
  return { chain, sleeps };
}
function makeUi(lang = 'ja') {
  const lines = [];
  return { t: makeTranslator(lang), println: (s) => lines.push(String(s)), warn: (s) => lines.push(String(s)), lines };
}

try {
  // ---------------------------------------------------------------
  // 1. 分類: 再試行してよい一時的な失敗だけ
  // ---------------------------------------------------------------
  const http = (status, extra = {}) => Object.assign(new Error('HTTP request failed.'), { name: 'HttpRequestError', status, ...extra });
  for (const status of [408, 429, 500, 502, 503, 504]) {
    eq(transientRpcFailure(http(status))?.kind, 'http', `HTTP ${status} is transient`);
  }
  for (const status of [400, 401, 403, 404, 413]) {
    eq(transientRpcFailure(http(status)), null, `HTTP ${status} is not retried (plan / auth / size refusal)`);
  }
  eq(transientRpcFailure(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))?.kind, 'timeout', 'timeout is transient');
  eq(transientRpcFailure(http(undefined, { cause: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) }))?.kind, 'network', 'connection reset is transient');
  eq(transientRpcFailure(Object.assign(new Error('x'), { name: 'HttpRequestError', cause: Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }) })), null, 'unknown host is a configuration error, not retried');
  eq(transientRpcFailure(Object.assign(new Error('x'), { name: 'HttpRequestError', cause: Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) })), null, 'connection refused is not retried');
  eq(transientRpcFailure(Object.assign(new Error('RPC Request failed.'), { name: 'RpcRequestError', code: -32005, details: 'rate limit exceeded' }))?.kind, 'rate_limit', 'JSON-RPC rate limit body is transient');
  eq(transientRpcFailure(Object.assign(new Error('RPC Request failed.'), { name: 'RpcRequestError', code: -32005, details: 'query returned more than 10000 results' })), null, 'too-many-logs range error is NOT retried');
  eq(transientRpcFailure(Object.assign(new Error('RPC Request failed.'), { name: 'RpcRequestError', code: -32000, details: 'execution reverted' })), null, 'revert is not retried');
  eq(transientRpcFailure(new Error('decode: non-canonical uid')), null, 'data errors are not retried');
  eq(transientRpcFailure(http(429, { headers: new Headers({ 'Retry-After': '3' }) }))?.retryAfterMs, 3000, 'Retry-After is read');

  // ---------------------------------------------------------------
  // 2. 再試行の制御（回数・待ち・上限）
  // ---------------------------------------------------------------
  {
    const sleeps = [];
    const retry = createRpcRetry({ sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 });
    let n = 0;
    const value = await retry.run(async () => { if (++n < 4) throw http(429); return 'ok'; });
    eq(value, 'ok', 'succeeds after transient failures');
    eq(sleeps, [1000, 2000, 4000], 'waits double each time (1s, 2s, 4s)');
    eq([retry.stats.retries, retry.stats.recovered, retry.stats.exhausted], [3, 1, 0], 'stats after recovery');
  }
  {
    const sleeps = [];
    const retry = createRpcRetry({ sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 });
    let n = 0;
    await assert.rejects(retry.run(async () => { n++; throw http(503); }), (e) => {
      ok(e instanceof RpcRetryExhaustedError, 'gives up with RpcRetryExhaustedError');
      eq(e.attempts, RPC_RETRY_DEFAULTS.maxRetries + 1, 'attempts = 1 + maxRetries');
      ok(e.message.includes('HTTP 503'), 'message names the status');
      ok(e.cause?.status === 503, 'original error kept as cause');
      return true;
    });
    eq(n, 6, 'tries exactly 6 times then stops (no endless loop)');
    eq(sleeps, [1000, 2000, 4000, 8000, 16000], 'five waits, capped at 16s');
  }
  {
    const retry = createRpcRetry({ sleep: async () => {}, random: () => 0.5 });
    let n = 0;
    await assert.rejects(retry.run(async () => { n++; throw new Error('execution reverted'); }), /execution reverted/);
    eq(n, 1, 'non-transient failure is not retried');
    n = 0;
    const original = http(429);
    await assert.rejects(retry.run(async () => { n++; throw original; }, { noRetry: true }), (e) => e === original);
    eq(n, 1, 'noRetry (retryCount: 0) keeps the original error and does not retry');
  }
  {
    // 全体の待ちの上限: 合計で 5 秒までしか待たない
    const sleeps = [];
    const retry = createRpcRetry({ totalWaitCapMs: 5000, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 });
    await assert.rejects(retry.run(async () => { throw http(429); }), RpcRetryExhaustedError);
    ok(sleeps.reduce((a, b) => a + b, 0) <= 5000, 'total wait never exceeds the cap');
    // 上限に達した後は、次の読み取りも1回で諦める（延々と待たない）
    let n = 0;
    await assert.rejects(retry.run(async () => { n++; throw http(429); }), RpcRetryExhaustedError);
    eq(n, 1, 'after the total cap is used up, a failing read gives up immediately');
  }
  {
    // Retry-After に従う（上限は maxDelayMs）
    const sleeps = [];
    const retry = createRpcRetry({ sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5 });
    let n = 0;
    await retry.run(async () => { if (++n < 2) throw http(429, { headers: new Headers({ 'Retry-After': '5' }) }); return 1; });
    eq(sleeps, [5000], 'Retry-After longer than the backoff is honored');
  }
  {
    // 知らせは間引く: 8秒に1回まで
    const notices = [];
    let clock = 0;
    const retry = createRpcRetry({ sleep: async (ms) => { clock += ms; }, now: () => clock, random: () => 0.5, onNotice: (x) => notices.push(x) });
    for (let i = 0; i < 3; i++) {
      let n = 0;
      await retry.run(async () => { if (++n < 3) throw http(429); return 1; });
    }
    ok(notices.length >= 1 && notices.length < 6, `notices are thinned out (${notices.length} for 6 retries)`);
    eq(notices[0], { attempt: 1, max: 5, waitMs: 1000, kind: 'http', status: 429 }, 'first notice carries attempt/max/wait');
  }

  // ---------------------------------------------------------------
  // 3. 実際の chain（HTTP の模擬）: 429 を数回返しても通る／上限を超えたら専用のエラー
  // ---------------------------------------------------------------
  {
    const calls = installFetch([json(429, { error: 'rate limited' }), json(429, 'slow down'), OK_CHAIN_ID()]);
    const ui = makeUi('ja');
    const { chain, sleeps } = makeChain({ ui });
    eq(await chain.chainId(), 31337, '429 twice then success: the read succeeds');
    eq(calls.length, 3, 'three HTTP requests were made');
    eq(sleeps, [1000, 2000], 'waited 1s and 2s');
    const printed = ui.lines.filter((l) => l.includes('RPC が混み合っています'));
    eq(printed.length, 1, 'one (thinned) waiting line is printed');
    ok(printed[0].includes('1/5'), 'the waiting line shows the attempt count');
    ok(!ui.lines.join('\n').includes('SECRET-API-KEY'), 'the RPC URL (API key) is not printed');
    eq(chain.rpcRetryStats().recovered, 1, 'chain exposes the retry stats');
  }
  for (const status of [502, 503, 504, 500]) {
    installFetch([json(status, { error: 'upstream' }), OK_CHAIN_ID()]);
    const { chain } = makeChain();
    eq(await chain.chainId(), 31337, `HTTP ${status} then success`);
  }
  {
    // 接続の切断（fetch が例外）
    installFetch([Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), OK_CHAIN_ID()]);
    const { chain } = makeChain();
    eq(await chain.chainId(), 31337, 'connection reset then success');
  }
  {
    // JSON-RPC の本文の混雑（HTTP 200）
    installFetch([json(200, { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'rate limit exceeded' } }), OK_CHAIN_ID()]);
    const { chain } = makeChain();
    eq(await chain.chainId(), 31337, 'JSON-RPC rate-limit body then success');
  }
  {
    const calls = installFetch([json(429, { error: 'rate limited' })]);
    const { chain } = makeChain();
    let error;
    try { await chain.chainId(); } catch (e) { error = e; }
    ok(error instanceof RpcRetryExhaustedError, 'persistent 429 ends with RpcRetryExhaustedError');
    eq(calls.length, 6, 'persistent 429: 6 requests then it stops');
    ok(isRpcRetryExhausted(error) && isRpcRetryExhausted(error.message), 'recognised from the error and from its text');
    ok(!String(error.message).includes('SECRET-API-KEY'), 'the exhausted error text does not contain the RPC URL');
    for (const lang of SUPPORTED_LANGS) {
      const t = makeTranslator(lang);
      eq(conciseRpcText(error, t), t('reason.rpcRetryExhausted'), `${lang}: shown as the dedicated RPC-problem message`);
      eq(conciseRpcText(`viem wrapper: Details: ${error.message}`, t), t('reason.rpcRetryExhausted'), `${lang}: also when wrapped in text`);
    }
    // 画面に出す文: データの不一致ではなく RPC の失敗と分かる（3言語）
    eq(makeTranslator('ja')('reason.rpcRetryExhausted'),
      '再試行しても RPC が応答しませんでした。データの不一致ではなく、RPC の応答の失敗です。時間をおくか別の RPC を選んで再実行してください。', 'ja text');
    ok(/not a data mismatch/.test(makeTranslator('en')('reason.rpcRetryExhausted')), 'en text says it is not a data mismatch');
    ok(makeTranslator('zh')('reason.rpcRetryExhausted').includes('不是数据不一致'), 'zh text says it is not a data mismatch');
  }

  // ---------------------------------------------------------------
  // 4. 再試行しない種類（データ・範囲・プランの断り・送信）
  // ---------------------------------------------------------------
  for (const [label, response] of [
    ['Alchemy free-tier fixed range (HTTP 400)', json(400, { jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.' } })],
    ['too many logs (HTTP 200 / -32005)', json(200, { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } })],
    ['execution reverted (HTTP 200)', json(200, { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } })],
    ['forbidden (HTTP 403)', json(403, 'Archive requests require a personal token.')],
    ['too large (HTTP 413)', json(413, 'too large')],
  ]) {
    const calls = installFetch([response]);
    const { chain, sleeps } = makeChain();
    let error;
    try { await chain.chainId(); } catch (e) { error = e; }
    ok(error && !isRpcRetryExhausted(error), `${label}: the original error is thrown (not an RPC-outage error)`);
    eq([calls.length, sleeps.length], [1, 0], `${label}: not retried`);
  }
  {
    const calls = installFetch([Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })]);
    const { chain } = makeChain();
    await assert.rejects(chain.chainId());
    eq(calls.length, 1, 'unknown host: not retried');
  }
  {
    const calls = installFetch([json(429, { error: 'x' })]);
    const { chain } = makeChain();
    await assert.rejects(chain.client.request({ method: 'eth_chainId' }, { retryCount: 0 }), (e) => !isRpcRetryExhausted(e));
    eq(calls.length, 1, 'client.request with retryCount: 0 (budgeted log reads) is not retried');
    const writes = installFetch([json(429, { error: 'x' })]);
    await assert.rejects(chain.client.request({ method: 'eth_sendRawTransaction', params: ['0x00'] }), (e) => !isRpcRetryExhausted(e));
    eq(writes.length, 1, 'write methods are never retried');
  }
  {
    // 再試行の層を回数が掛け算にしない（viem 側の再試行を切っている）
    const calls = installFetch([json(429, { error: 'x' })]);
    const { chain } = makeChain({ retry: { maxRetries: 2 } });
    await assert.rejects(chain.chainId(), RpcRetryExhaustedError);
    eq(calls.length, 3, 'maxRetries=2 means exactly 3 requests (no hidden viem retries)');
  }

  // ---------------------------------------------------------------
  // 5. 結果の扱い: FAIL ではなく未検証（partial）。画面の文はデータの不一致と区別できる
  // ---------------------------------------------------------------
  {
    installFetch([json(429, { error: 'x' })]);
    const { chain } = makeChain();
    let error;
    try { await chain.chainId(); } catch (e) { error = e; }

    const report = createReport();
    // viem が包んだ形（Details に原因の本文が入る）でも、検査の fail は未検証に直る
    report.check('check.system.auditUnavailable', 'fail', { error: `The contract function failed.\n\nDetails: ${error.message}` });
    const entry = report.get('check.system.auditUnavailable');
    eq([entry.status, entry.reason], ['skip', 'rpc_unavailable'], 'an RPC-outage failure is recorded as unverified, not as FAIL');
    eq(report.hasFail(), false, 'no FAIL is recorded for an RPC outage');
    eq(messageId(entry), 'reason.rpcRetryExhausted', 'its message is the dedicated RPC-problem sentence');
    ok(rpcUnavailableStop(report), 'the outage is detectable for the summary');
    eq(categorize({ fatal: false, stopped: false, report }), 'partial', 'result category is partial');
    eq(EXIT_CODE_OF.partial, 1, 'partial exits with 1');

    // 本物の不合格は不合格のまま（RPC の失敗と混ぜない）
    report.check('check.stageA.rootMatch', 'fail', { reason: 'mismatch' });
    eq(report.get('check.stageA.rootMatch').status, 'fail', 'a real mismatch stays FAIL');
    eq(categorize({ fatal: false, stopped: false, report }), 'fail', 'a real FAIL wins over the outage');

    // 警告（warn）は warn のまま理由だけ付く
    const report2 = createReport();
    report2.check('fact.system.adminRotationUnavailable', 'warn', { error: error.message });
    eq([report2.get('fact.system.adminRotationUnavailable').status, report2.get('fact.system.adminRotationUnavailable').reason], ['warn', 'rpc_unavailable'], 'warn keeps its status and gets the reason');

    // 無関係なエラー文は影響を受けない
    const report3 = createReport();
    report3.check('check.system.auditUnavailable', 'fail', { error: 'HTTP request failed. Status: 403' });
    eq(report3.get('check.system.auditUnavailable').status, 'fail', 'other errors are still FAIL');

    // 中断用の記録（index.js の catch が使う）
    const report4 = createReport();
    report4.rpcUnavailable('check.main.fatal', { error: error.message });
    eq([report4.get('check.main.fatal').status, report4.get('check.main.fatal').reason], ['skip', 'rpc_unavailable'], 'main stop is unverified');
    eq(categorize({ fatal: false, stopped: true, report: report4 }), 'partial', 'stopped by an RPC outage is partial, not fatal');

    // 最終まとめに、データの不一致ではない旨が先頭に出る（3言語）
    for (const lang of SUPPORTED_LANGS) {
      const lines = [];
      const ui = { t: makeTranslator(lang), println: (s) => lines.push(String(s)), warn: (s) => lines.push(String(s)), redactText: (s) => s };
      report4.renderSummary(ui, { blockNum: 1, cfg: {}, data: {} });
      ok(lines.join('\n').includes(ui.t('summary.rpcOutageStop')), `${lang}: summary states the RPC outage`);
      ok(!lines.join('\n').includes(ui.t('reason.failed')) || lines.join('\n').includes(ui.t('summary.rpcOutageStop')), `${lang}: the generic "checks failed" sentence is not the only message`);
    }
    // 検証範囲の未検証の理由は「RPC の失敗」
    const rows = verificationCoverage({ list: () => report4.list(), get: (id) => report4.get(id), getFact: () => undefined });
    ok(rows.every((row) => row.verified === false), 'nothing is called verified after an RPC outage stop');
    ok(rows.every((row) => ['rpcOutage', 'failed'].includes(row.reason)), 'unverified reason is the RPC outage');
  }

  // ---------------------------------------------------------------
  // 5b. 「RPC の失敗」の印は外から作れない（版 28 の見直し・2026-12-07）
  //     運営が R2 の値（例: game_selection.json の entryPeriodEnd）やエラーの文に決まった文言を仕込んでも、
  //     データの不一致の FAIL は FAIL のまま（SKIP・partial にすり替わらない）。
  // ---------------------------------------------------------------
  {
    const forgedTexts = [
      'rpc_retry_exhausted: gave up after 6 attempts (HTTP 429)',
      'rpc_retry_exhausted#00000000000000000000000000000000: gave up after 6 attempts (HTTP 429)',
      `R2 JSON parse failed: x: rpc_retry_exhausted: gave up after 6 attempts (timeout)`,
    ];
    for (const forged of forgedTexts) {
      ok(!isRpcRetryExhausted(forged), `forged text is not an RPC outage: ${forged.slice(0, 40)}`);
      ok(!isRpcRetryExhausted(new Error(forged)), 'forged Error message is not an RPC outage');
      ok(!isRpcRetryExhausted(new Error('wrapped', { cause: new Error(forged) })), 'forged text in the cause chain is not an RPC outage');
      eq(conciseRpcText(forged, (key) => key) === 'reason.rpcRetryExhausted', false, 'forged text is not shown as the RPC-outage reason');
      const report = createReport();
      report.check('check.stageB.entryPeriodEndField', 'fail', { file: forged, computed: '2026-12-07 17:00:00' });
      eq([report.get('check.stageB.entryPeriodEndField').status, report.get('check.stageB.entryPeriodEndField').reason ?? null], ['fail', null],
        'a data mismatch carrying forged text stays FAIL');
      ok(report.hasFail(), 'the forged text does not hide the FAIL');
      eq(categorize({ fatal: false, stopped: false, report }), 'fail', 'the run is still categorised as fail (exit 2)');
      eq(rpcUnavailableStop(report), null, 'no RPC-outage stop is reported');
    }
    // 本物の上限超えの文は、この実行の乱数を含むので今どおり認める
    const real = new RpcRetryExhaustedError(new Error('429'), { attempts: 6, kind: 'http', status: 429 });
    ok(isRpcRetryExhausted(real) && isRpcRetryExhausted(real.message) && isRpcRetryExhausted(`Details: ${real.message}`), 'the genuine marker is still recognised');
    ok(!real.message.startsWith('rpc_retry_exhausted: gave up'), 'the genuine marker carries the per-run nonce');
    const report = createReport();
    report.check('check.system.auditUnavailable', 'fail', { error: `Details: ${real.message}` });
    eq([report.get('check.system.auditUnavailable').status, report.get('check.system.auditUnavailable').reason], ['skip', 'rpc_unavailable'], 'a genuine RPC outage is still SKIP');
  }

  // ---------------------------------------------------------------
  // 5c. 確定した不一致と無関係な読み取りの失敗が同居する検査は FAIL のまま（版 28 の独立レビューの S2）
  //     下げるのは params の一番上の error（検査の失敗の原因そのもの）が RPC の上限超えのときだけ。
  // ---------------------------------------------------------------
  {
    const real = new RpcRetryExhaustedError(new Error('429'), { attempts: 6, kind: 'http', status: 429 });
    const mixed = [
      // 例A: future-anchor の current は正典でないと確定・pending の読み取りだけが上限超え
      ['check.system.futureAnchorProvider', { details: { current: { ok: false, address: '0xbad' }, pending: { error: real.message } } }],
      // 例B: provider の読み取りが上限超え・claimed は許される2つの値のどちらでもない
      ['check.system.futureAnchorHash', { expected: '0x11', claimed: '0x22', providerReadError: real.message }],
      // 例C: R2 由来の不一致と、警告・履歴の読めない分の読み取りの失敗
      ['check.stageC.rosterLiveAnchor', { failures: ['groupId list/order mismatch'], warnings: [real.message], historyUnreadable: [{ error: real }] }],
    ];
    for (const [id, params] of mixed) {
      const report = createReport();
      report.check(id, 'fail', params);
      eq([report.get(id).status, report.get(id).reason ?? null], ['fail', null], `${id}: a settled mismatch with an unrelated RPC failure stays FAIL`);
      eq(categorize({ fatal: false, stopped: false, report }), 'fail', `${id}: the run is fail (exit 2), not partial`);
      eq(rpcUnavailableStop(report), null, `${id}: not reported as an RPC outage`);
    }
    // 入れ子の warn も RPC の理由を付けない（本物の警告の中身をまとめから消さない）
    const report = createReport();
    report.check('check.stageC.rosterLiveAnchor', 'warn', { lateRegistrations: 2, warnings: [real.message] });
    eq([report.get('check.stageC.rosterLiveAnchor').status, report.get('check.stageC.rosterLiveAnchor').reason ?? null], ['warn', null], 'a warn with a nested RPC failure keeps its own content');
    // 一番上の error が Error のときは今どおり下げる
    const report2 = createReport();
    report2.check('check.stageC.evidenceAcc', 'fail', { error: real });
    eq([report2.get('check.stageC.evidenceAcc').status, report2.get('check.stageC.evidenceAcc').reason], ['skip', 'rpc_unavailable'], 'a top-level RPC-outage Error is still SKIP');
  }

  // ---------------------------------------------------------------
  // 5d. 緊急モードでは RPC の上限超えでも FAIL を下げない（版 28 の Lean 監査 M-1）
  //     緊急の書き出しの関門は SKIP を拒まないので、下げると配線の検査を経ずに full（exit 0）になる。
  // ---------------------------------------------------------------
  {
    const real = new RpcRetryExhaustedError(new Error('503'), { attempts: 6, kind: 'http', status: 503 });
    const report = createReport({ rpcDowngrade: false });
    report.check('check.system.auditUnavailable', 'fail', { error: real.message });
    eq([report.get('check.system.auditUnavailable').status, report.get('check.system.auditUnavailable').reason ?? null], ['fail', null], 'emergency mode: an RPC outage stays FAIL');
    ok(report.hasFail(), 'emergency mode: the FAIL is visible to the export gate');
    report.check('fact.system.adminRotationUnavailable', 'warn', { error: real.message });
    eq(report.get('fact.system.adminRotationUnavailable').reason ?? null, null, 'emergency mode: no RPC reason is attached');
    // 通常モード（既定）は今どおり下げる
    const normal = createReport();
    normal.check('check.system.auditUnavailable', 'fail', { error: real.message });
    eq(normal.get('check.system.auditUnavailable').status, 'skip', 'normal mode still downgrades a genuine RPC outage');
    // 配線: verifyOneBlock は緊急モードで下げない report を作る・緊急の試行も同じ
    const { readFileSync } = await import('node:fs');
    const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const resultsSource = readFileSync(new URL('../src/stages/results.js', import.meta.url), 'utf8');
    ok(indexSource.includes('const report = createReport({ rpcDowngrade: !cfg.emergencySource });'), 'verifyOneBlock disables the downgrade in emergency mode');
    ok(/trialCtx = \{\s*\.\.\.ctx,\s*report: createReport\(\{ rpcDowngrade: false \}\)/.test(resultsSource), 'the emergency trial report disables the downgrade');
    eq((resultsSource.match(/createReport\(/g) || []).length, 1, 'results.js has no other report without the setting');
  }

  // ---------------------------------------------------------------
  // 6. 3言語の文言がそろっている
  // ---------------------------------------------------------------
  for (const key of ['rpc.retrying', 'reason.rpcRetryExhausted', 'reason.rpcOutage', 'summary.rpcOutageStop', 'verdict.rpcOutage']) {
    const texts = SUPPORTED_LANGS.map((lang) => makeTranslator(lang)(key, { seconds: 2, attempt: 1, max: 5 }));
    ok(texts.every((text) => text !== key && text.length > 0), `${key}: present in all languages`);
    ok(new Set(texts).size === 3, `${key}: translated (not copied) per language`);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log(`rpc-retry-unit: ${assertions} assertions passed`);
