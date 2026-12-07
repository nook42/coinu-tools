// 便 RPCHINT（2026-12-01）: 選んだノードが過去ログ（eth_getLogs）を断って検証が止まったとき、
// 「運営の結果の問題ではなくノードの制限」「RPC を替えれば残りを検証できる見込み」と伝え、
// FAIL（exit 2）・fatal（exit 3）に数えず未検証の停止（##RESULT partial・exit 1）にする。
// 外部通信なし（fetch をプロセス内で差し替える）・.env を読まない。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { http, parseAbiItem } from 'viem';
import { isFixedWidthLogPlanLimit, LOGS_UNAVAILABLE, logsUnavailableFailure, markLogsUnavailable } from '../src/archive.js';
import { t as makeTranslator, SUPPORTED_LANGS } from '../src/i18n.js';
import { publicnodeExplanation, VERIFICATION_AREAS } from '../src/verification-areas.js';

let assertions = 0;
const eq = (a, b, label) => { assert.deepEqual(a, b, label); assertions++; };
const ok = (a, label) => { assert.ok(a, label); assertions++; };

// 相対 import を絶対に直して data: URL で読む（変異を入れるため）。
async function load(file, replacements = []) {
  const url = new URL(file, import.meta.url);
  let source = readFileSync(url, 'utf8');
  for (const [before, after] of replacements) {
    ok(source.split(before).length === 2, `replacement target is unique in ${file}: ${before.slice(0, 60)}`);
    source = source.replace(before, after);
  }
  source = source.replace(/from '([^']+)'/g,
    (_, path) => `from '${path.startsWith('.') ? new URL(path, url).href : import.meta.resolve(path)}'`);
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}#${Math.random()}`);
}

const NODE = 'https://ethereum-rpc.publicnode.com';
const SENTENCE = {
  ja: `選んだノード（${NODE}）が過去のログの読み出しを断ったため、ここで検証が止まりました。運営の結果の問題ではなく、ノードの制限です。過去の記録を広い範囲で読める RPC（例: 鍵の要らない Tenderly の公開 RPC、または有料プランの Alchemy など）に選び直すと、残りの検証（採点・報酬・ZKP）まで進める見込みです。`,
  en: `The selected node (${NODE}) refused to read historical logs, so verification stopped here. This is a limit of the node, not a problem with the operator's results. If you choose an RPC that can read historical records over wide ranges (for example, Tenderly's public RPC, which needs no key, or a paid Alchemy plan), the remaining checks (scoring, rewards and ZKP) should be able to run.`,
  zh: `所选节点（${NODE}）拒绝读取历史日志，验证在此处停止。这不是运营方结果的问题，而是节点的限制。改选可大范围读取历史记录的 RPC（例如无需密钥的 Tenderly 公共 RPC，或付费方案的 Alchemy 等）后，有望继续完成其余的验证（评分、奖励与 ZKP）。`,
};
const NODE_LIMIT = {
  ja: 'ノードの制限で止まりました。RPC を替えると検証できる見込みです',
  en: 'stopped by a limit of the node; switching the RPC should let this part be verified',
  zh: '因节点的限制而停止；更换 RPC 后有望验证此部分',
};
const EVIDENCE_STOP = {
  ja: 'Stage C の Evidence の読み出しで止まり、採点と報酬・ZKP まで届きません',
  en: 'Stage C stops when reading Evidence, so scoring, rewards and ZKP are not reached',
  zh: 'Stage C 在读取 Evidence 时停止，无法到达评分、奖励与 ZKP',
};
eq([...SUPPORTED_LANGS].sort(), ['en', 'ja', 'zh'], 'three languages');

// ---------------------------------------------------------------
// 1. 印（Symbol の欄・cause の鎖・JSON から作れない）
// ---------------------------------------------------------------
{
  const base = new Error('HTTP request failed.');
  eq(logsUnavailableFailure(base), null, 'no mark on a plain error');
  ok(markLogsUnavailable(base, NODE) === base, 'mark returns the same error object');
  eq(logsUnavailableFailure(base), { node: NODE }, 'mark carries the node');
  eq(base.message, 'HTTP request failed.', 'mark does not change the message');
  eq(Object.keys(base).includes('logsUnavailable'), false, 'mark is not an enumerable field');
  eq(JSON.stringify({ e: base }), JSON.stringify({ e: new Error('x') }), 'mark is not serialised');
  eq(logsUnavailableFailure(new Error('outer', { cause: new Error('mid', { cause: base }) })), { node: NODE }, 'mark found through cause chain');
  const spoof = JSON.parse('{"logsUnavailable":{"node":"x"},"reason":"logs_unavailable","code":"logs_unavailable"}');
  eq(logsUnavailableFailure(spoof), null, 'JSON fields cannot forge the mark');
  eq(logsUnavailableFailure(Object.assign(new Error('x'), { code: LOGS_UNAVAILABLE })), null, 'code field is not the mark');
  const loop = new Error('loop'); loop.cause = loop;
  eq(logsUnavailableFailure(loop), null, 'cause loop terminates');
  eq(logsUnavailableFailure(null), null, 'null is not marked');
  // 反証 F5: 同じエラーに2回付けても投げず、最初の印を保つ
  const twice = markLogsUnavailable(new Error('x'), 'first');
  ok(markLogsUnavailable(twice, 'second') === twice, 'second mark does not throw');
  eq(logsUnavailableFailure(twice), { node: 'first' }, 'first mark is kept');
  eq(isFixedWidthLogPlanLimit(Object.assign(new Error('x'), { code: -32600, message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.' })), false,
    'plan-limit classification reads only the HTTP response structure');
  eq(logsUnavailableFailure('logs_unavailable'), null, 'string is not marked');
}

// ---------------------------------------------------------------
// 2. chain.js の getLogs の包み: 選んだノードの拒否が「過去の記録を読めない」型のときだけ印を付ける
// ---------------------------------------------------------------
const PUBLIC = { code: -32602, message: 'Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode' };
const RANGE = { code: 35, message: 'ranges over 10000 blocks are not supported on free plan' };
const LIMIT = { code: -32602, message: 'invalid block range params' };
const FALLBACKS = ['https://eth.drpc.org', 'https://rpc.flashbots.net', 'https://eth.merkle.io'];
const originalFetch = globalThis.fetch;
function rpcResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
async function getLogsWith({ primary, fallback, chainMutation = [] }) {
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const req = JSON.parse(init?.body ?? '{}');
    seen.push(url);
    const reply = (r) => {
      if (r.result !== undefined) return rpcResponse(200, { jsonrpc: '2.0', id: req.id, result: r.result });
      return rpcResponse(r.status, { jsonrpc: '2.0', id: req.id, error: r.error });
    };
    if (url.startsWith(NODE)) return reply(primary);
    if (FALLBACKS.some((u) => url.startsWith(u))) return reply(fallback);
    throw new Error(`unexpected URL ${url}`);
  };
  try {
    const { createChain } = await load('../src/chain.js', chainMutation);
    const chain = createChain({ chainIdExpected: 1, contracts: {}, rpcUrls: [NODE] }, null, http(NODE, { retryCount: 0 }));
    const event = parseAbiItem('event ResultSubmitted(uint256 indexed blockNum, uint256 indexed seq, address indexed sender, bytes data, uint256 timestamp)');
    try {
      const logs = await chain.client.getLogs({ address: `0x${'22'.repeat(20)}`, event, fromBlock: 100n, toBlock: 150n });
      return { logs, error: null, seen };
    } catch (error) { return { logs: null, error, seen }; }
  } finally { globalThis.fetch = originalFetch; }
}
const refused = { status: 403, error: PUBLIC };
const fallbackDown = { status: 403, error: { code: -32000, message: 'forbidden' } };
{
  const r = await getLogsWith({ primary: refused, fallback: fallbackDown });
  ok(r.error, 'publicnode refusal with all fallbacks down throws');
  eq(logsUnavailableFailure(r.error), { node: NODE }, 'publicnode refusal is marked with the selected node');
  ok(r.error.message.includes('eth_getLogs failed on the selected RPC'), 'existing hint text is kept on the error');
  ok(FALLBACKS.every((u) => r.seen.some((s) => s.startsWith(u))), 'all fallbacks were tried before marking');
}
for (const [label, primary] of [
  ['range limit', { status: 200, error: RANGE }],
  ['invalid range', { status: 200, error: LIMIT }],
  ['plain 403', { status: 403, error: { code: -32000, message: 'forbidden' } }],
]) {
  const r = await getLogsWith({ primary, fallback: fallbackDown });
  ok(r.error, `${label}: throws`);
  eq(logsUnavailableFailure(r.error), null, `${label}: not marked (stays an unexpected error)`);
}
// Alchemy の無料プラン（2026-12-01 実測の応答の形）: 固定の幅の上限は印つき
const ALCHEMY_FREE = { code: -32600, message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x64, 0x6d]. Upgrade to PAYG for expanded block range.' };
{
  const r = await getLogsWith({ primary: { status: 400, error: ALCHEMY_FREE }, fallback: fallbackDown });
  eq(logsUnavailableFailure(r.error), { node: NODE }, 'Alchemy free-tier fixed width limit is marked');
  const r2 = await getLogsWith({ primary: { status: 400, error: ALCHEMY_FREE }, fallback: fallbackDown, chainMutation: [[
    "historicalStateFailure(primaryErr) === 'archive_unavailable' || isFixedWidthLogPlanLimit(primaryErr)",
    "historicalStateFailure(primaryErr) === 'archive_unavailable'",
  ]] });
  eq(logsUnavailableFailure(r2.error), null, 'mutant (no plan-limit classification) is detected');
}
for (const [label, primary] of [
  ['result-count limit (operator can inflate)', { status: 400, error: { code: -32600, message: 'query returned more than 10000 results' } }],
  ['response size limit', { status: 200, error: { code: -32005, message: 'Log response size exceeded.' } }],
  ['plan text with another code', { status: 400, error: { code: -32602, message: ALCHEMY_FREE.message } }],
]) {
  const r = await getLogsWith({ primary, fallback: fallbackDown });
  ok(r.error, `${label}: throws`);
  eq(logsUnavailableFailure(r.error), null, `${label}: not marked`);
}
{
  const r = await getLogsWith({ primary: refused, fallback: { result: [] } });
  eq(r.error, null, 'fallback success does not throw');
  eq(r.logs, [], 'fallback logs are returned');
}
{
  // 変異: 印を付けない包み → 印が無くなる（試験が効いていること）
  const r = await getLogsWith({ primary: refused, fallback: fallbackDown, chainMutation: [[
    "markLogsUnavailable(primaryErr, urls.map(displayRpcUrl).join(', '));", 'void 0;',
  ]] });
  eq(logsUnavailableFailure(r.error), null, 'mutant (no mark in chain.js) is detected');
}

// ---------------------------------------------------------------
// 3. verifyOneBlock: 段を差し替えて、止まった理由の分類・まとめの文・終了コードを固定する
// ---------------------------------------------------------------
const STAGE_STUBS = [
  ["import { parseEntryUid, runEntriesReusable, runSelectionReusable, verifyOwnEntry } from './entry-membership.js';",
    `const parseEntryUid = () => null; const verifyOwnEntry = async () => ({});
     const runEntriesReusable = async (ctx) => {
       ctx.report.check('check.stageA.applicantHashRegistered', 'pass', {});
       ctx.report.check('check.stageA.rootMatch', 'pass', {});
       ctx.report.check('check.stageA.earlyFreeze', 'pass', {});
       return { stop: false };
     };
     const runSelectionReusable = async (ctx) => {
       ctx.report.check('check.stageB.selectionPresent', 'pass', {});
       ctx.report.check('check.stageB.playersMatch', 'pass', {});
       ctx.report.check('check.stageB.randao', 'pass', {});
       return { stop: false };
     };`],
  ["import { run as runGrouping } from './stages/grouping.js';",
    `const runGrouping = async (ctx) => { ctx.report.check('check.stageB.groupsMatch', 'pass', {}); ctx.data.groupsDerived = []; return { stop: false }; };`],
  ["import { run as runResults } from './stages/results.js';",
    'const runResults = async (ctx) => globalThis.__rpchintStageC(ctx);'],
];
const artifactDir = mkdtempSync(join(tmpdir(), 'rpchint-'));
// ブロック0の実物と同じく ZKP の証明つき（kind 'proof'）にして、⓪ の未検証の理由も見る。
const chain = {
  blockStates: async () => ({ root: `0x${'ab'.repeat(32)}`, zkEpochPlusOne: 1 }),
  proofRequired: async () => false,
  vkeyEpoch: async () => ({ vkey: `0x${'cd'.repeat(32)}`, verifier: `0x${'ef'.repeat(20)}`, guestSourceHash: `0x${'01'.repeat(32)}` }),
};
const EMERGENCY_STUB = [
  `import {
  resolveEmergencyGenerationMap, selectEmergencyServerSubmissions, writeEmergencyResultSet,
} from './emergency.js';`,
  `const resolveEmergencyGenerationMap = async () => ({ fileMap: null });
   const selectEmergencyServerSubmissions = async () => ({ selectedByUid: {}, candidates: [] });
   const writeEmergencyResultSet = async () => { throw new Error('not used'); };`,
];
async function scenario(lang, stageC, { indexMutation = [], reportMutation = [], emergency = false } = {}) {
  const extra = [EMERGENCY_STUB];
  if (reportMutation.length) {
    const mutated = await load('../src/report.js', reportMutation);
    globalThis.__rpchintReport = mutated;
    extra.push(["import { createReport, displayParams, messageId, stageVerdictIssues } from './report.js';",
      'const { createReport, displayParams, messageId, stageVerdictIssues } = globalThis.__rpchintReport;']);
  }
  const index = await load('../src/index.js', [...STAGE_STUBS, ...extra, ...indexMutation]);
  const t = makeTranslator(lang);
  const out = [];
  const warns = [];
  const ui = { t, redactText: String, println: (s = '') => out.push(String(s)), warn: (s = '') => warns.push(String(s)),
    section: () => {}, askYesNo: async () => true, isInteractive: false };
  globalThis.__rpchintStageC = stageC;
  const cfg = { nonInteractive: true, reuse: false, artifactDir, chainIdExpected: 1, contracts: {}, lang,
    ...(emergency ? { emergencySource: artifactDir, emergencyApplicantRegistration: null, emergencyAuthority: null } : {}) };
  const outcome = await index.verifyOneBlock(cfg, chain, ui, 0, {});
  const machine = [];
  const emitted = index.emitNonInteractiveOutcome({ println: (s) => machine.push(s) }, outcome, null);
  return { outcome, text: out.join('\n'), warns: warns.join('\n'), machine: machine.join('\n'), emitted,
    category: index.categorize(outcome), exitCodeOf: index.EXIT_CODE_OF, t };
}
const markedThrow = async () => { throw markLogsUnavailable(new Error('HTTP request failed.'), NODE); };

for (const lang of ['ja', 'en', 'zh']) {
  const t = makeTranslator(lang);
  eq(t('summary.logsUnavailableStop', { node: NODE }), SENTENCE[lang], `${lang}: sentence text`);
  eq(t('reason.nodeLimit'), NODE_LIMIT[lang], `${lang}: node-limit reason text`);
  eq(t('main.publicnodeEvidenceStop'), EVIDENCE_STOP[lang], `${lang}: publicnode evidence-stop text`);

  // 3-1. 印つきの停止 → partial / exit 1・FAIL に入れない・冒頭の一文・未検証の理由
  const r = await scenario(lang, markedThrow);
  eq(r.outcome.fatal, false, `${lang}: not fatal`);
  eq(r.outcome.stopped, true, `${lang}: stopped`);
  eq(r.outcome.report.hasFail(), false, `${lang}: no FAIL recorded`);
  const fatal = r.outcome.report.get('check.main.fatal');
  eq([fatal.status, fatal.reason, fatal.params.node], ['skip', LOGS_UNAVAILABLE, NODE], `${lang}: check.main.fatal is a node-limit skip`);
  eq(r.category, 'partial', `${lang}: category partial`);
  eq(r.emitted, { category: 'partial', exitCode: 1 }, `${lang}: exit 1`);
  ok(r.machine.includes('##RESULT partial'), `${lang}: ##RESULT partial`);
  ok(r.machine.includes('##CHECK check.main.fatal skip'), `${lang}: ##CHECK check.main.fatal skip`);
  ok(r.warns.includes(SENTENCE[lang]), `${lang}: the sentence is shown when it stops`);
  ok(!r.warns.includes(t('main.fatal', { error: '@@' }).split('@@')[0]), `${lang}: no unexpected-error warning`);
  const lines = r.text.split('\n');
  const title = lines.findIndex((l) => l === t('summary.title', { block: 0 }));
  ok(title >= 0, `${lang}: summary title`);
  eq(lines[title + 3], `⚠ ${SENTENCE[lang]}`, `${lang}: sentence at the top of the summary`);
  ok(!r.text.includes(t('summary.failsHeader')), `${lang}: not listed under FAIL`);
  ok(!r.text.includes(t('reason.stopped')), `${lang}: generic stopped reason is replaced`);
  ok(r.text.includes(t('summary.areaUnverified', { reason: NODE_LIMIT[lang] })), `${lang}: unverified rows carry the node-limit reason`);
  ok(r.text.includes(t('notVerified.results', { reason: NODE_LIMIT[lang] })), `${lang}: ③ carries the node-limit reason`);
  ok(r.text.includes(t('notVerified.zkProof', { reason: NODE_LIMIT[lang] })), `${lang}: ⓪ carries the node-limit reason`);

  // 3-2. 独立した検査の本物の FAIL は今どおり exit 2（一文は出るが FAIL を隠さない）
  const f = await scenario(lang, async (ctx) => {
    ctx.report.check('check.stageC.manifestAnchor', 'fail', { reason: 'independent' });
    return markedThrow();
  });
  eq(f.category, 'fail', `${lang}: independent FAIL stays fail`);
  eq(f.emitted.exitCode, 2, `${lang}: independent FAIL stays exit 2`);
  ok(f.text.includes(t('summary.failsHeader')), `${lang}: FAIL header still shown`);

  // 3-3. 印の無い予期しないエラーは今どおり fatal / exit 3（文も今どおり）
  const u = await scenario(lang, async () => { throw new Error('boom'); });
  eq([u.outcome.fatal, u.category, u.emitted.exitCode], [true, 'fatal', 3], `${lang}: unmarked error stays fatal / exit 3`);
  eq(u.outcome.report.get('check.main.fatal').status, 'fail', `${lang}: unmarked error stays a FAIL record`);
  ok(!u.text.includes(SENTENCE[lang]) && !u.warns.includes(SENTENCE[lang]), `${lang}: no node-limit sentence for unmarked errors`);
  ok(u.text.includes(t('reason.stopped')), `${lang}: generic stopped reason kept for unmarked errors`);
  ok(!u.text.includes(NODE_LIMIT[lang]), `${lang}: no node-limit reason for unmarked errors`);

  // 3-4. 印が cause の奥にあっても同じ扱い
  const c = await scenario(lang, async () => {
    try { await markedThrow(); } catch (error) { throw new Error('wrapped', { cause: error }); }
  });
  eq([c.category, c.emitted.exitCode], ['partial', 1], `${lang}: marked cause is partial / exit 1`);

  // 4. publicnode の説明: 「検証できないこと」の末尾に一行
  const explanation = publicnodeExplanation(t);
  const cannot = explanation.indexOf(t('main.publicnodeCannot'));
  ok(cannot > 0, `${lang}: cannot header`);
  eq(explanation.at(-1), `  ・${EVIDENCE_STOP[lang]}`, `${lang}: evidence-stop line is the last cannot item`);
  eq(explanation.length, 1 + 2 + VERIFICATION_AREAS.length + 1, `${lang}: only one line added`);
}

// 反証 F1: 緊急モードでは印つきでも従来どおり fatal（止まった検証から結果一式を書き出させない）
{
  const e = await scenario('ja', markedThrow, { emergency: true });
  eq([e.outcome.fatal, e.category, e.emitted.exitCode], [true, 'fatal', 3], 'emergency mode keeps marked stops fatal / exit 3');
  eq(e.outcome.report.get('check.main.fatal').status, 'fail', 'emergency mode records the stop as FAIL (export gate refuses)');
  const m = await scenario('ja', markedThrow, { emergency: true, indexMutation: [['} else if (!cfg.emergencySource && logsUnavailableFailure(e)) {', '} else if (logsUnavailableFailure(e)) {']] });
  eq(m.category, 'partial', 'mutant (no emergency guard) is detected');
}

// 5. 変異: 試験が直しの各部を捕まえること
{
  const noBranch = await scenario('ja', markedThrow, { indexMutation: [["} else if (!cfg.emergencySource && logsUnavailableFailure(e)) {", '} else if (false) {']] });
  eq([noBranch.category, noBranch.emitted.exitCode], ['fatal', 3], 'mutant (no index.js branch) is detected');
  const noReason = await scenario('ja', markedThrow, { reportMutation: [["const stoppedReason = logsStop ? 'nodeLimit' : rpcStop ? 'rpcOutage' : 'stopped';", "const stoppedReason = 'stopped';"]] });
  ok(noReason.text.includes(makeTranslator('ja')('reason.stopped')), 'mutant (no summary reason) is detected');
  const noTop = await scenario('ja', markedThrow, { reportMutation: [['const logsStop = logsUnavailableStop({ get });', 'const logsStop = null;']] });
  ok(!noTop.text.includes(`⚠ ${SENTENCE.ja}`), 'mutant (no top sentence) is detected');
}

rmSync(artifactDir, { recursive: true, force: true });
console.log(`rpchint-logs-stop-unit: PASS (${assertions} assertions; 6 mutants killed)`);
