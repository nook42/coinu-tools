// 便 GROUP5・便8（V）: 検証ツールが組分けの規則を「そのブロック番号の規則」で作り直すことの歯。
//
// formGroups(players, seed, majorLangs, blockNum) は、blockNum が K（写しの GM の
// GROUPING_RULE_V2_FROM_BLOCK）以上なら新しい式（組の数 ceil(P/5)・拠出 4倍／1.5倍の切り上げ）、
// K 未満なら旧い式（max(floor(P/4), ceil(P/5))・3倍／1倍）で組む。
// 検証ツールは公開の組を厳密に照らすので、
//   - 旧いブロック（K−1）を旧い式で、新しいブロック（K）を新しい式で組んだ公開の組は通り、
//   - 規則の違う組（K を旧い式・K−1 を新しい式）は失敗にする
// ことを、ネットワークに出ない偽の ctx・保管庫で固定する。
//
//   1. 通常の組分けの段 run(ctx)（src/stages/grouping.js）の check.stageB.groupsMatch
//      （主要言語なしの全員ミックス 20人・新旧で同じ 12人・主要言語のある 22人）
//   2. 主要言語の宣言を使う別の道（今の majorLangs で合わず、N の summary の宣言で作り直す道）
//   3. 緊急の再構成（src/emergency.js）: GCP の入口 selectGcpGroupGameInputs と、
//      既定の入口の selectPreviousBlockInputs（前ブロックの版を組の再現で選ぶ）
//   4. 変異: 呼び出し元がブロック番号を渡し忘れる（N → 0）と、上の「通る」側が落ちること
//   5. vkey の世代ごとの組分けの規則（config.js の zkGroupingRuleV2FromBlockByEpoch）と、段 C の check.stageC.zkEpoch の
//      WARN（旧い規則だけの世代で K 以上のブロックを証明した・2026-12-08 便 GROUP5 の安全性の再確認）
//
// 🔴 K の値は写しの GM の定数から読む（直書きしない）。K が動いても盤の時刻は K から作る。
// 🔴 変異の写しは src/ の中に一時ファイルとして置き（相対 import を解くため）、finally と exit で必ず消す。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { concatHex, keccak256, stringToHex } from 'viem';

import { categorize } from '../src/index.js';
import { createReport } from '../src/report.js';
import { hashLikeBackend, sha256HexOfString } from '../src/json-utils.js';
import { run as baseRunGrouping } from '../src/stages/grouping.js';
import { reconstructCanonicalRosterPayloads, recordZkpState } from '../src/stages/results.js';
import { DEFAULTS as VERIFIER_DEFAULTS } from '../src/config.js';
import { groupingRuleForEpoch, epochGroupingRuleMismatch } from '../src/zkp.js';
import * as baseEmergency from '../src/emergency.js';
import {
  GameMasterDO, GROUPING_RULE_V2_FROM_BLOCK,
} from '../vendor/workers/game_workers/game-master-DO.js';
import { buildRosterMemberCommitment } from '../vendor/workers/game_workers/lib/roster-member-root.js';
import { computeDeclaredTimesMs } from '../vendor/workers/game_workers/lib/timeline-check.js';

const K = GROUPING_RULE_V2_FROM_BLOCK;
const OLD = K - 1;
const verifierRoot = path.resolve(import.meta.dirname, '..');

let passed = 0;
let failed = 0;
function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  ok: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ---------------------------------------------------------------
// 一時の置き場（変異の写し・保管庫）。どの終わり方でも消す。
// ---------------------------------------------------------------
const tempFiles = new Set();
const tempDirs = new Set();
function cleanupSync() {
  for (const file of tempFiles) { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } }
  for (const dir of tempDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  tempFiles.clear();
  tempDirs.clear();
}
process.on('exit', cleanupSync);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { cleanupSync(); process.exit(130); });
}
async function makeTempDir(label) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `group5-${label}-`));
  tempDirs.add(dir);
  return dir;
}

// 変異の写しを src/ の中に置いて読み込む（相対 import を本物に解かせる）。
async function loadMutant(relative, replacements, tag) {
  const original = await fsp.readFile(path.join(verifierRoot, relative), 'utf8');
  let mutated = original;
  for (const [from, to, expectedCount] of replacements) {
    const count = mutated.split(from).length - 1;
    if (count !== expectedCount) {
      throw new Error(`${tag}: expected ${expectedCount} occurrence(s) of ${JSON.stringify(from)} in ${relative}, found ${count}`);
    }
    mutated = mutated.split(from).join(to);
  }
  const dir = path.dirname(path.join(verifierRoot, relative));
  const file = path.join(dir, `.group5-mutant-${process.pid}-${tag}.mjs`);
  tempFiles.add(file);
  await fsp.writeFile(file, mutated);
  return import(`${pathToFileURL(file).href}?group5=${Date.now()}`);
}

const gm = new GameMasterDO({ storage: {} }, {});
const publishedShape = (groups) => groups.map((g) => ({
  groupId: g.groupId, lang: g.lang, mixed: g.mixed, members: g.members.map((m) => m.data.uid),
}));
const sizesOf = (groups) => groups.map((g) => g.members.length);
const seedOf = (randao, applicantHash) => keccak256(concatHex([randao, applicantHash, stringToHex('group')]));

// ---------------------------------------------------------------
// 盤（新旧で結果が違う人数・同じ人数・主要言語のある盤）
// ---------------------------------------------------------------
const MIX_LANGS = ['ja', 'en', 'fr', 'de', 'es'];
function mixedPlayers(count, prefix) {
  return Array.from({ length: count }, (_, i) => ({
    globalIndex: i,
    data: { uid: `${prefix}-u${i}`, lang: MIX_LANGS[i % MIX_LANGS.length],
      addr: `0x${(i + 1).toString(16).padStart(40, '0')}` },
  }));
}
// 主要言語 ja が 20人・非主要 en が 2人（非主要が1割以下: 旧 3×2=6人／新 4×2=8人を主要から出す）。
function majorPlayers(prefix) {
  return Array.from({ length: 22 }, (_, i) => ({
    globalIndex: i,
    data: { uid: `${prefix}-u${i}`, lang: i >= 20 ? 'en' : 'ja',
      addr: `0x${(i + 1).toString(16).padStart(40, '0')}` },
  }));
}

check(`K（GROUPING_RULE_V2_FROM_BLOCK）は写しの GM から読む正の安全整数（K=${K}）`,
  Number.isSafeInteger(K) && K >= 1);
{
  const seed = seedOf(`0x${'51'.repeat(32)}`, `0x${'52'.repeat(32)}`);
  const p20 = mixedPlayers(20, 'pre20');
  const old20 = await gm.formGroups(p20, seed, [], OLD);
  const new20 = await gm.formGroups(p20, seed, [], K);
  check('前提: 全員ミックス 20人は旧い式で 4人×5組・新しい式で 5人×4組（盤が新旧を分ける）',
    isDeepStrictEqual(sizesOf(old20), [4, 4, 4, 4, 4])
      && isDeepStrictEqual(sizesOf(new20), [5, 5, 5, 5])
      && !isDeepStrictEqual(publishedShape(old20), publishedShape(new20)),
    JSON.stringify({ old: sizesOf(old20), new: sizesOf(new20) }));
  const p12 = mixedPlayers(12, 'pre12');
  check('前提: 全員ミックス 12人は新旧で同じ組（境目が人数の条件どおり）',
    isDeepStrictEqual(publishedShape(await gm.formGroups(p12, seed, [], OLD)),
      publishedShape(await gm.formGroups(p12, seed, [], K))));
  const p22 = majorPlayers('pre22');
  const oldMajor = await gm.formGroups(p22, seed, ['ja'], OLD);
  const newMajor = await gm.formGroups(p22, seed, ['ja'], K);
  const mixedCount = (groups) => groups.filter((g) => g.mixed)
    .reduce((sum, g) => sum + g.members.length, 0);
  check('前提: 主要言語 ja の盤は混ぜ方の比で分かれる（ミックスの人数 旧 2+6=8・新 2+8=10）',
    mixedCount(oldMajor) === 8 && mixedCount(newMajor) === 10
      && !isDeepStrictEqual(publishedShape(oldMajor), publishedShape(newMajor)),
    JSON.stringify({ old: mixedCount(oldMajor), new: mixedCount(newMajor) }));
  let threw = null;
  try { await gm.formGroups(p20, seed, []); } catch (error) { threw = String(error?.message || error); }
  check('前提: 写しの formGroups はブロック番号が無いと throw する（既定値に落ちない）',
    threw !== null && threw.includes('blockNum'), String(threw));
}

// ---------------------------------------------------------------
// 1・2. 通常の組分けの段 run(ctx)
// ---------------------------------------------------------------
function prevSummaryOf(kind, prev) {
  if (kind === 'ja') {
    return {
      schemaVersion: 2, blockNum: prev, majorLangs: ['ja'],
      groups: [{ group_id: 0, status: 'completed',
        members: Array.from({ length: 200 }, (_, i) => ({
          userId: `prev-ja-${i}`, lang: 'ja', is_disqualified: 0,
        })) }],
    };
  }
  return { schemaVersion: 2, blockNum: prev, noGame: true, majorLangs: [], groups: [], totalGroups: 0 };
}
function prevVersion(kind, prev) {
  const summary = prevSummaryOf(kind, prev);
  const raw = JSON.stringify(summary);
  const manifest = {
    blockNum: prev, algorithm: 'keccak256-merkle', rules: { minChars: 500 },
    files: { [`games/block${prev}/summary.json`]: sha256HexOfString(raw) },
  };
  const core = `0x${sha256HexOfString(JSON.stringify({
    blockNum: manifest.blockNum, algorithm: manifest.algorithm,
    rules: manifest.rules, files: manifest.files,
  }))}`;
  return { summary, raw, manifest, core };
}

// players を ruleBlock の規則で groupLangs により組み、ブロック N の公開物として run(ctx) に通す。
//   history: 'single' = 前ブロックの登録は1回（現在値 prevKind）
//            'changed' = 組分けの前に ja の版（行0）、組分けの後に prevKind の版（行1）が登録された
async function runStageB({
  N, players, ruleBlock, groupLangs = [], prevKind = 'noGame',
  declaredLangs = groupLangs, history = 'single', runner = baseRunGrouping,
}) {
  const selection = {
    blockNum: N, randao: `0x${'61'.repeat(32)}`, applicantHash: `0x${'62'.repeat(32)}`, players,
  };
  const groupSeed = seedOf(selection.randao, selection.applicantHash);
  const groups = await gm.formGroups(players, groupSeed, groupLangs, ruleBlock);
  const gameGroups = gm.createGroupSummary(N, groups, selection);
  const summary = {
    schemaVersion: 2, blockNum: N, majorLangs: declaredLangs,
    groups: groups.map((group) => ({
      group_id: group.groupId,
      members: group.members.map((member) => ({ userId: member.data.uid })),
    })),
  };
  const prev = N - 1;
  const current = prevVersion(prevKind, prev);
  const rows = history === 'changed'
    ? [
      { index: 0, hash: prevVersion('ja', prev).core, registeredBlock: 10, registeredAt: 100,
        signer: `0x${'c1'.repeat(20)}` },
      { index: 1, hash: current.core, registeredBlock: 20, registeredAt: 200,
        signer: `0x${'c2'.repeat(20)}` },
    ]
    : [{ index: 0, hash: current.core, registeredBlock: 10, registeredAt: 100,
      signer: `0x${'c1'.repeat(20)}` }];
  const entryEndSec = N + 1; // startTimeEntryMs=0・blockTimeMs=1000
  const jsonRes = (data, raw = JSON.stringify(data)) => ({ data, raw });
  const report = createReport();
  const lines = [];
  const ctx = {
    cfg: { observerSource: null },
    blockNum: N,
    data: { gameSelection: selection, players, reuseFiles: false },
    report,
    ui: { println: (line = '') => lines.push(String(line)), t: (id) => id },
    r2: {
      fetchJson: async (key) => {
        if (key === `games/block${N}/summary.json`) return jsonRes(summary);
        if (key === `entries/block${N}/game_groups.json`) return jsonRes(gameGroups);
        if (prev >= 0 && key === `games/block${prev}/summary.json`) return jsonRes(current.summary, current.raw);
        if (prev >= 0 && key === `verification/block${prev}/manifest.json`) return jsonRes(current.manifest);
        return null;
      },
    },
    chain: {
      getTimingConstants: async () => ({ startTimeEntryMs: 0, blockTimeMs: 1000, gamePeriodMs: 1000 }),
      currentGrace: async () => 150 - entryEndSec, // chattingStart=150s（行0=100s は前・行1=200s は後）
      otherRegistrationCount: async () => 0,
      otherRegistrationAt: async () => null,
      getResultHash: async () => ({ hash: rows.at(-1).hash, updated: rows.at(-1).registeredBlock,
        signer: rows.at(-1).signer }),
      resultRegistrationCount: async () => rows.length,
      resultRegistrationAt: async (_block, index) => rows[index],
      resultRegistrationHistory: async () => ({ count: rows.length, rows }),
    },
  };
  const result = await runner(ctx);
  const category = categorize({ fatal: false, report, stopped: result.stop });
  return {
    category, lines, stop: result.stop,
    groupsMatch: report.get('check.stageB.groupsMatch')?.status ?? null,
    groupsMatchRuleFrom: report.get('check.stageB.groupsMatch')?.params?.ruleFrom ?? null,
    groupCount: report.get('check.stageB.groupCount')?.status ?? null,
    majorLangs: report.get('check.stageB.majorLangs')?.status ?? null,
    majorLangsLabel: report.getFact('majorLangs') ?? null,
    prevAnchor: report.get('check.stageB.prevAnchor')?.status ?? null,
    checks: report.list().map((entry) => `${entry.id}=${entry.status}`),
  };
}
const brief = (r) => JSON.stringify({ groupsMatch: r.groupsMatch, groupCount: r.groupCount,
  majorLangs: r.majorLangs, prevAnchor: r.prevAnchor, category: r.category, checks: r.checks });

// 1-a. 全員ミックス 20人（主要言語なし）
const RUN_MIX = [
  { N: OLD, ruleBlock: OLD, expect: 'pass', label: `ブロック K−1（${OLD}）を旧い式で組んだ公開の組 → pass` },
  { N: K, ruleBlock: K, expect: 'pass', label: `ブロック K（${K}）を新しい式で組んだ公開の組 → pass` },
  { N: K, ruleBlock: OLD, expect: 'fail', label: `ブロック K（${K}）を旧い式で組んだ公開の組 → fail（運営が旧い式を選んだ）` },
  { N: OLD, ruleBlock: K, expect: 'fail', label: `ブロック K−1（${OLD}）を新しい式で組んだ公開の組 → fail` },
];
for (const c of RUN_MIX) {
  const r = await runStageB({ N: c.N, players: mixedPlayers(20, `mix20-b${c.N}`), ruleBlock: c.ruleBlock });
  check(`1 run(ctx)・全員ミックス 20人: ${c.label}`,
    r.groupsMatch === c.expect
      && (c.expect === 'pass'
        ? r.category === 'full' && r.groupCount === 'pass' && r.majorLangs === 'pass'
        : r.category === 'fail' && r.groupCount === 'fail'),
    brief(r));
}

// 1-a′. 2026-12-09（ユーザーの決め）: 組分けの照合の文に、このツールが知る切り替えのブロック（K）を PASS と FAIL の両方で載せる。
{
  const { t } = await import('../src/i18n.js');
  const passRun = await runStageB({ N: K, players: mixedPlayers(20, `mix20-rule-b${K}`), ruleBlock: K });
  const failRun = await runStageB({ N: K, players: mixedPlayers(20, `mix20-rule-b${K}`), ruleBlock: OLD });
  check('1-a′ groupsMatch の params.ruleFrom は PASS・FAIL とも vendor の K',
    passRun.groupsMatch === 'pass' && passRun.groupsMatchRuleFrom === K
      && failRun.groupsMatch === 'fail' && failRun.groupsMatchRuleFrom === K,
    JSON.stringify([passRun.groupsMatchRuleFrom, failRun.groupsMatchRuleFrom]));
  const rendered = ['en', 'ja', 'zh'].map((lang) => t(lang)('check.stageB.groupsMatch',
    { count: 4, index: 0, expected: 'x', actual: 'y', ruleFrom: K }));
  check('1-a′ 3言語の文に K が載り、{ruleFrom} が残らない',
    rendered.every((line) => line.includes(`${K}`) && !line.includes('{ruleFrom}'))
      && rendered[1].includes(`ブロック ${K} 以降は基本5人`), JSON.stringify(rendered));
}

// 1-b. 全員ミックス 12人（新旧で同じ組）: K−1 と K のどちらでも、どちらの式で作っても pass
for (const [N, ruleBlock] of [[OLD, OLD], [OLD, K], [K, K], [K, OLD]]) {
  const r = await runStageB({ N, players: mixedPlayers(12, `mix12-b${N}`), ruleBlock });
  check(`1 run(ctx)・全員ミックス 12人: ブロック ${N} を ブロック ${ruleBlock} の式で組んでも pass（新旧で同じ人数）`,
    r.groupsMatch === 'pass' && r.category === 'full', brief(r));
}

// 1-c. 主要言語のある盤（前ブロックの summary から ja が主要言語に出る）
if (OLD >= 1) {
  const RUN_MAJOR = [
    { N: OLD, ruleBlock: OLD, expect: 'pass' },
    { N: K, ruleBlock: K, expect: 'pass' },
    { N: K, ruleBlock: OLD, expect: 'fail' },
    { N: OLD, ruleBlock: K, expect: 'fail' },
  ];
  for (const c of RUN_MAJOR) {
    const r = await runStageB({ N: c.N, players: majorPlayers(`maj-b${c.N}`), ruleBlock: c.ruleBlock,
      groupLangs: ['ja'], prevKind: 'ja' });
    check(`1 run(ctx)・主要言語 ja の盤（混ぜ方 3倍→4倍）: ブロック ${c.N} を ブロック ${c.ruleBlock} の式で組んだ公開の組 → ${c.expect}`,
      r.groupsMatch === c.expect && r.majorLangsLabel === 'ja' && r.prevAnchor === 'pass'
        && r.category === (c.expect === 'pass' ? 'full' : 'fail'),
      brief(r));
  }
} else {
  console.log('  skip: 主要言語のある盤は K−1 が 1 以上のときだけ（ブロック 0 には主要言語が無い）');
}

// 2. 主要言語の宣言を使う別の道（今の majorLangs=[] で合わず、N の summary の ja で作り直す）
if (OLD >= 1) {
  const DECLARED = [
    { N: OLD, ruleBlock: OLD, expect: 'pass' },
    { N: K, ruleBlock: K, expect: 'pass' },
    { N: K, ruleBlock: OLD, expect: 'fail' },
    { N: OLD, ruleBlock: K, expect: 'fail' },
  ];
  for (const c of DECLARED) {
    const r = await runStageB({ N: c.N, players: majorPlayers(`decl-b${c.N}`), ruleBlock: c.ruleBlock,
      groupLangs: ['ja'], declaredLangs: ['ja'], prevKind: 'noGame', history: 'changed' });
    const usedDeclaredPath = r.lines.some((line) => line.startsWith('##OBSERVER_SOURCE_REQUIRED'));
    check(`2 宣言の道: ブロック ${c.N} を ブロック ${c.ruleBlock} の式で組んだ公開の組 → ${c.expect}`
      + (c.expect === 'pass' ? '（宣言の ja で作り直して通る）' : '（宣言の道でも救われない）'),
      c.expect === 'pass'
        ? r.groupsMatch === 'pass' && usedDeclaredPath && r.majorLangs === 'warn'
          && r.majorLangsLabel === 'ja' && r.category === 'full'
        : r.groupsMatch === 'fail' && !usedDeclaredPath && r.category === 'fail',
      `${brief(r)} declaredPath=${usedDeclaredPath}`);
  }
}

// ---------------------------------------------------------------
// 3-a. 緊急の再構成・既定の入口: selectPreviousBlockInputs（前ブロックの版を組の再現で選ぶ）
//      （test/q24-emergency-unit.mjs の P6 の盤と同じ作り。ブロック番号と時刻を K から作る）
// ---------------------------------------------------------------
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function runDefaultEmergency({ N, ruleBlock, emergency = baseEmergency }) {
  const { manifestCoreHash, resolveEmergencyGenerationMap } = emergency;
  const dir = await makeTempDir(`default-b${N}-r${ruleBlock}`);
  const save = async (relative, value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    await fsp.writeFile(path.join(dir, relative), text);
    return { savedFile: relative, sha256: digest(Buffer.from(text)), bytes: Buffer.byteLength(text),
      observedAt: '2026-11-27T00:00:00.000Z' };
  };
  const prev = N - 1;
  const oldSummary = prevSummaryOf('ja', prev);
  const newSummary = prevSummaryOf('noGame', prev);
  const oldSummaryRow = await save('old-summary.bin', oldSummary);
  const newSummaryRow = await save('new-summary.bin', newSummary);
  const summaryKey = `games/block${prev}/summary.json`;
  const manifestKey = `verification/block${prev}/manifest.json`;
  const oldManifest = { blockNum: prev, algorithm: 'sha256', rules: {}, files: { [summaryKey]: oldSummaryRow.sha256 } };
  const newManifest = { blockNum: prev, algorithm: 'sha256', rules: {}, files: { [summaryKey]: newSummaryRow.sha256 } };
  const oldManifestRow = await save('old-manifest.bin', oldManifest);
  const newManifestRow = await save('new-manifest.bin', newManifest);
  const oldCore = manifestCoreHash(oldManifest);
  const newCore = manifestCoreHash(newManifest);

  const players = majorPlayers(`p6-b${N}`);
  const selection = { blockNum: N, randao: `0x${'61'.repeat(32)}`, applicantHash: `0x${'62'.repeat(32)}`, players };
  const groupSeed = seedOf(selection.randao, selection.applicantHash);
  const groups = await gm.formGroups(players, groupSeed, ['ja'], ruleBlock);
  const gameGroups = gm.createGroupSummary(N, groups, selection);
  gameGroups.prevResultRegistration = { index: '0', registeredBlock: '30', registeredAt: '300', hash: oldCore };
  const selectionRow = await save('selection.bin', selection);
  const gameGroupsRow = await save('game-groups.bin', gameGroups);
  const currentSummaryRow = await save('current-summary.bin', { blockNum: N, majorLangs: ['ja'] });
  const currentManifest = {
    blockNum: N, algorithm: 'sha256', rules: {},
    files: {
      [`entries/block${N}/game_selection.json`]: selectionRow.sha256,
      [`entries/block${N}/game_groups.json`]: gameGroupsRow.sha256,
      [`games/block${N}/summary.json`]: currentSummaryRow.sha256,
    },
  };
  currentManifest.manifestHash = manifestCoreHash(currentManifest);
  const currentManifestRow = await save('current-manifest.bin', currentManifest);
  const index = {
    schemaVersion: 1, kind: 'r2-backup-observer-block-archive', blockNum: N,
    sourceRunId: 'group5-default', complete: true,
    objects: {
      [`verification/block${N}/manifest.json`]: [{ ...currentManifestRow, generation: 1, observationOrdinal: '00000001:00000000' }],
      [`entries/block${N}/game_selection.json`]: [{ ...selectionRow, generation: 1, observationOrdinal: '00000001:00000001' }],
      [`entries/block${N}/game_groups.json`]: [{ ...gameGroupsRow, generation: 1, observationOrdinal: '00000001:00000002' }],
      [`games/block${N}/summary.json`]: [{ ...currentSummaryRow, generation: 1, observationOrdinal: '00000001:00000003' }],
      [manifestKey]: [
        { ...oldManifestRow, generation: 1, observationOrdinal: '00000000:00000000' },
        { ...newManifestRow, generation: 2, observationOrdinal: '00000002:00000000' },
      ],
      [summaryKey]: [
        { ...oldSummaryRow, generation: 1, observationOrdinal: '00000000:00000001' },
        { ...newSummaryRow, generation: 2, observationOrdinal: '00000002:00000001' },
      ],
    },
  };
  await fsp.mkdir(path.join(dir, '_observer'), { recursive: true });
  await fsp.writeFile(path.join(dir, '_observer/generation-index.json'), JSON.stringify(index));
  const historyRows = [
    { index: 0, hash: oldCore, registeredBlock: 30, registeredAt: 300, signer: `0x${'a1'.repeat(20)}` },
    { index: 1, hash: newCore, registeredBlock: 40, registeredAt: 400, signer: `0x${'a2'.repeat(20)}` },
  ];
  const chain = {
    getTimingConstants: async () => ({ startTimeEntryMs: 0, blockTimeMs: 1000, gamePeriodMs: 1000 }),
    currentGrace: async () => 325 - (N + 1), // chattingStart=325s（行0=300s は前・行1=400s は後）
    getResultHash: async (block) => (Number(block) === prev
      ? { hash: newCore, updated: 40, signer: `0x${'a2'.repeat(20)}` }
      : { hash: currentManifest.manifestHash, updated: 50, signer: `0x${'a3'.repeat(20)}` }),
    resultRegistrationCount: async () => historyRows.length,
    resultRegistrationAt: async (_block, registrationIndex) => historyRows[registrationIndex],
    resultRegistrationHistory: async () => ({ count: historyRows.length, rows: historyRows }),
  };
  try {
    const resolved = await resolveEmergencyGenerationMap({ sourceDir: dir, chain, blockNum: N });
    return { resolved, error: null, oldManifestRow, oldSummaryRow, manifestKey, summaryKey };
  } catch (error) {
    return { resolved: null, error, oldManifestRow, oldSummaryRow, manifestKey, summaryKey };
  }
}
function defaultAccepted(r) {
  return r.error === null
    && r.resolved.fileMap.get(r.manifestKey) === r.oldManifestRow.savedFile
    && r.resolved.fileMap.get(r.summaryKey) === r.oldSummaryRow.savedFile
    && r.resolved.previousResultRegistration?.selectedIndex === 0;
}
function defaultRejected(r) {
  return r.error instanceof Error
    && /no saved result version can reproduce block \d+ grouping/.test(r.error.message)
    && (r.error.emergencyDifferences ?? []).some((d) => d.checkId === 'check.stageB.prevAnchor'
      && (d.rebuilt?.candidates ?? []).length > 0);
}
const briefEmergency = (r) => JSON.stringify({
  error: r.error ? String(r.error.message).slice(0, 240) : null,
  selected: r.resolved?.previousResultRegistration ?? null,
});

if (OLD >= 1) {
  for (const c of [
    { N: K, ruleBlock: K, accept: true },
    { N: K, ruleBlock: OLD, accept: false },
    { N: OLD, ruleBlock: OLD, accept: true },
    { N: OLD, ruleBlock: K, accept: false },
  ]) {
    const r = await runDefaultEmergency(c);
    check(`3 緊急・既定の入口（selectPreviousBlockInputs）: ブロック ${c.N} の保存物を ブロック ${c.ruleBlock} の式で組んだ組 → `
      + (c.accept ? '前ブロックの版（行0）を選んで受け入れる' : '「no saved result version can reproduce」で拒む'),
      c.accept ? defaultAccepted(r) : defaultRejected(r), briefEmergency(r));
  }
}

// ---------------------------------------------------------------
// 3-b. 緊急の再構成・GCP の入口: selectGcpGroupGameInputs
//      （test/q24-emergency-unit.mjs の m2FullGcpArchive と M3 の N>=1 の盤と同じ作り）
// ---------------------------------------------------------------
const GCP_TIMING = { startTimeEntryMs: 0, blockTimeMs: 50_000, gamePeriodMs: 1000, submitPeriodMs: 1000 };
const GCP_PINS = { gameMaxPlayers: 2100, confirmationBlocks: 64, claimDataFormat: 'chunked-v1' };
const GCP_TARGET = { mixHash: `0x${'61'.repeat(32)}`, hash: `0x${'71'.repeat(32)}` };

function applicantIntermediate(blockNum, infos, entriesByFilename) {
  const hashList = infos.map((info, workerIndex) => {
    const entries = info.entries.map(({ filename, number }) => ({
      filename, hash: hashLikeBackend(entriesByFilename.get(filename)), number,
    }));
    return { workerIndex, hash: hashLikeBackend({ block_num: blockNum, status: 'success', entries }) };
  });
  const hash = hashList.map(({ workerIndex, hash: workerHash }) => ({
    filename: `${String(workerIndex).padStart(2, '0')}_hash`, hash: workerHash,
  }));
  hash.sort((a, b) => a.filename.localeCompare(b.filename));
  return { block_num: blockNum, status: 'success', hash };
}

async function runGcpEmergency({ n, ruleBlock, count = 20, emergency = baseEmergency }) {
  const { manifestCoreHash, resolveEmergencyGenerationMap } = emergency;
  const sourceDir = await makeTempDir(`gcp-b${n}-r${ruleBlock}`);
  await fsp.mkdir(path.join(sourceDir, '_observer/generations'), { recursive: true });
  const objects = {};
  let ordinal = 0;
  const put = async (key, value) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    const savedFile = `_observer/generations/${String(++ordinal).padStart(5, '0')}.bin`;
    await fsp.writeFile(path.join(sourceDir, savedFile), raw);
    const row = { savedFile, sha256: digest(Buffer.from(raw)), bytes: Buffer.byteLength(raw),
      generation: ordinal, observationOrdinal: String(ordinal).padStart(8, '0') };
    (objects[key] ||= []).push(row);
    return row;
  };
  const entries = Array.from({ length: count }, (_, i) => ({ uid: `g5-b${n}-u${i}`, lang: 'en',
    addr: `0x${String(i + 1).padStart(40, '0')}` }));
  const infos = Array.from({ length: 100 }, (_, worker) => ({
    entries: worker === 0 ? [{ filename: '00_0', number: count }] : [],
  }));
  for (let worker = 0; worker < 100; worker++) {
    await put(`entries/block${n}/info/${String(worker).padStart(2, '0')}_info.json`, infos[worker]);
  }
  await put(`entries/block${n}/entries/00_0.json`, entries);
  const root = `0x${hashLikeBackend(applicantIntermediate(n, infos, new Map([['00_0', entries]])))}`;
  const players = entries.map((data, globalIndex) => ({ globalIndex, localIndex: globalIndex, file: '00_0', data }));
  // 応募者の登録は応募の締切（50·(n+1) 秒）以後でなければ採られない。q24 の盤（n=0・1）の
  // 登録ブロック 100 を、K から作る n でも締切ちょうどになるよう 50·(n+1) にする（時刻＝ブロック番号）。
  const applicantBlock = 50 * (n + 1);
  const selection = { applicantHash: root, hashRegisteredBlock: applicantBlock,
    confirmationBlocks: 64, targetBlockNum: applicantBlock + 64, entryPeriodEnd: 50_000 * (n + 1),
    totalEntries: count, totalSelected: count, targetBlockHash: GCP_TARGET.hash,
    randao: GCP_TARGET.mixHash, players };
  await put(`entries/block${n}/game_selection.json`, selection);
  const groupSeed = seedOf(selection.randao, selection.applicantHash);
  // 🔴 公開（保存）の組だけを ruleBlock の規則で組む。保管庫の他の物（名簿の登録値 C を含む）は
  //    その組に合わせて正しく作るので、食い違いは「規則の違い」だけになる。
  const groups = await gm.formGroups(players, groupSeed, [], ruleBlock);
  const groupSummary = gm.createGroupSummary(n, groups, selection);
  if (n > 0) groupSummary.prevResultRegistration = { status: 'none' };
  const groupsRow = await put(`entries/block${n}/game_groups.json`, groupSummary);
  const roster = reconstructCanonicalRosterPayloads(n, groups);
  if (n > 0) {
    await put(`games/block${n}/roster/manifest.json`, roster.manifestText);
    for (const [groupId, groupText] of roster.groupTexts) {
      await put(`games/block${n}/roster/group${groupId}.json`, groupText);
    }
  }
  const declared = computeDeclaredTimesMs({ startTimeMs: 0, blockTimeMs: 50_000,
    gamePeriodMs: 1000, submitPeriodMs: 1000, confirmations: 64 }, n, 20);
  await put(`games/block${n}/summary.json`, {
    ...gm.buildBlockSummaryForR2(n, groups, []), majorLangs: [],
    timeline: { graceSec: 20, chattingStart: declared.chattingStart,
      submittingStart: declared.submittingStart, closeAt: declared.closeAt,
      completedAt: declared.completedAt },
  });
  for (const group of groups) {
    await put(`games/block${n}/group${group.groupId}.json`, {
      meta: { blockNum: n, groupId: group.groupId },
      members: group.members.map((member) => ({ uid: member.data.uid })),
      messages: [], receipts: [], archivedAt: '2026-11-27T00:00:00.000Z',
    });
  }
  // 前ブロック（n−1）: 0名 noGame の summary と、それを載せた manifest（M3 の N>=1 の盤と同じ）
  let prevRegistration = null;
  if (n > 0) {
    const prevSummaryKey = `games/block${n - 1}/summary.json`;
    const prevSummaryRow = await put(prevSummaryKey, { schemaVersion: 2, blockNum: n - 1, noGame: true, groups: [] });
    const prevManifest = { blockNum: n - 1, algorithm: 'sha256', rules: {},
      files: { [prevSummaryKey]: prevSummaryRow.sha256 } };
    await put(`verification/block${n - 1}/manifest.json`, prevManifest);
    prevRegistration = { hash: manifestCoreHash(prevManifest), registeredBlock: 100,
      registeredAt: 100, signer: `0x${'12'.repeat(20)}` };
  }
  const index = { kind: 'r2-backup-observer-block-archive', complete: true, blockNum: n, objects };
  await fsp.writeFile(path.join(sourceDir, '_observer/generation-index.json'), JSON.stringify(index));
  const rosterHash = n > 0
    ? buildRosterMemberCommitment({ blockNum: n, manifestText: roster.manifestText,
      groupTexts: roster.groupTexts }).C
    : null;
  const chain = {
    applicantRegistrationCount: async () => 1,
    applicantRegistrationAt: async () => ({ hash: root, registeredBlock: applicantBlock, signer: '0x01' }),
    getTimingConstants: async () => GCP_TIMING,
    getBlock: async (number) => ({ ...GCP_TARGET, timestamp: Number(number) }),
    getResultHash: async (block) => (n > 0 && Number(block) === n - 1 ? prevRegistration : { hash: null }),
    resultRegistrationCount: async () => (n > 0 ? 1 : 0),
    resultRegistrationAt: async () => prevRegistration,
    getOtherHash: async () => null,
    otherRegistrationCount: async () => (n > 0 ? 1 : 0),
    otherRegistrationAt: async () => ({ hash: rosterHash,
      registeredBlock: 50 * (n + 1) + 10, registeredAt: 50 * (n + 1) + 10 }),
    currentGrace: async () => 20,
    chatWindow: async () => ({ chatCloseAt: 50 * (n + 1) + 21 }),
  };
  try {
    const resolved = await resolveEmergencyGenerationMap({ sourceDir, chain, blockNum: n,
      authority: 'gcp', pins: GCP_PINS });
    return { resolved, error: null, groupsRow, groupsKey: `entries/block${n}/game_groups.json` };
  } catch (error) {
    return { resolved: null, error, groupsRow, groupsKey: `entries/block${n}/game_groups.json` };
  }
}
function gcpAccepted(r) {
  return r.error === null && r.resolved.fileMap.get(r.groupsKey) === r.groupsRow.savedFile;
}
function gcpRejected(r) {
  if (!(r.error instanceof Error)) return false;
  const candidates = (r.error.emergencyDifferences ?? [])
    .filter((d) => d.checkId === 'emergency.gcpGroupsCandidates')
    .flatMap((d) => d.rebuilt?.candidates ?? []);
  return /no saved generation reproduces Stage B/.test(r.error.message)
    && candidates.length > 0
    && candidates.every((c) => c.reason === 'game_groups differs from vendored formGroups or chain-linked seed');
}
const briefGcp = (r) => JSON.stringify({
  error: r.error ? String(r.error.message).slice(0, 240) : null,
  candidates: (r.error?.emergencyDifferences ?? []).filter((d) => d.checkId === 'emergency.gcpGroupsCandidates')
    .flatMap((d) => d.rebuilt?.candidates ?? []).map((c) => c.reason),
});

{
  const gcpCases = [
    { n: K, ruleBlock: K, accept: true },
    { n: K, ruleBlock: OLD, accept: false },
    ...(OLD >= 1 ? [
      { n: OLD, ruleBlock: OLD, accept: true },
      { n: OLD, ruleBlock: K, accept: false },
    ] : []),
  ];
  for (const c of gcpCases) {
    const r = await runGcpEmergency(c);
    check(`3 緊急・GCP の入口（selectGcpGroupGameInputs）: ブロック ${c.n} の保存物を ブロック ${c.ruleBlock} の式で組んだ組（20人） → `
      + (c.accept ? '受け入れる' : '「game_groups differs from vendored formGroups」で拒む'),
      c.accept ? gcpAccepted(r) : gcpRejected(r), briefGcp(r));
  }
}

// ---------------------------------------------------------------
// 4. 変異: 呼び出し元がブロック番号を渡し忘れる（N → 0）と「通る」側が落ちる
// ---------------------------------------------------------------
try {
  const mutantMain = await loadMutant('src/stages/grouping.js', [
    ['gm.formGroups(players, groupSeed, majorLangs, N)', 'gm.formGroups(players, groupSeed, majorLangs, 0)', 1],
  ], 'main');
  const normal = await runStageB({ N: K, players: mixedPlayers(20, `mix20-b${K}`), ruleBlock: K,
    runner: mutantMain.run });
  check('4 変異（grouping.js の本線の formGroups の N → 0）: ブロック K を新しい式で組んだ公開の組が fail になる（歯が効いている）',
    normal.groupsMatch === 'fail' && normal.category === 'fail', brief(normal));
  if (OLD >= 1) {
    const major = await runStageB({ N: K, players: majorPlayers(`maj-b${K}`), ruleBlock: K,
      groupLangs: ['ja'], prevKind: 'ja', runner: mutantMain.run });
    check('4 変異（同上）: 主要言語の盤でもブロック K の正しい組が fail になる',
      major.groupsMatch === 'fail', brief(major));

    const mutantDeclared = await loadMutant('src/stages/grouping.js', [
      ['gm.formGroups(players, groupSeed, declaredMajorLangs, N)',
        'gm.formGroups(players, groupSeed, declaredMajorLangs, 0)', 1],
    ], 'declared');
    const declared = await runStageB({ N: K, players: majorPlayers(`decl-b${K}`), ruleBlock: K,
      groupLangs: ['ja'], declaredLangs: ['ja'], prevKind: 'noGame', history: 'changed',
      runner: mutantDeclared.run });
    check('4 変異（grouping.js の宣言の道の formGroups の N → 0）: 宣言の道で通っていたブロック K の正しい組が fail になる',
      declared.groupsMatch === 'fail', brief(declared));

    const mutantPrevious = await loadMutant('src/emergency.js', [
      ['        majorLangs,\n        blockNum,\n      ));', '        majorLangs,\n        0,\n      ));', 1],
    ], 'previous');
    const previous = await runDefaultEmergency({ N: K, ruleBlock: K, emergency: mutantPrevious });
    check('4 変異（emergency.js の selectPreviousBlockInputs の formGroups の blockNum → 0）: 受け入れていたブロック K の正しい組を拒む',
      !defaultAccepted(previous) && previous.error instanceof Error, briefEmergency(previous));
  }
  const mutantGcp = await loadMutant('src/emergency.js', [
    ['gm.formGroups(selection.data.players, groupSeed, option.langs, n)',
      'gm.formGroups(selection.data.players, groupSeed, option.langs, 0)', 2],
  ], 'gcp');
  const gcp = await runGcpEmergency({ n: K, ruleBlock: K, emergency: mutantGcp });
  check('4 変異（emergency.js の selectGcpGroupGameInputs の formGroups の n → 0）: 受け入れていたブロック K の正しい組を拒む',
    gcpRejected(gcp), briefGcp(gcp));
} finally {
  cleanupSync();
}

// ---------------------------------------------------------------
// 5. vkey の世代ごとの組分けの規則（2026-12-08 便 GROUP5 の安全性の再確認・S4 の多層防御）
//    config.js の zkGroupingRuleV2FromBlockByEpoch と、段 C の check.stageC.zkEpoch の WARN。
// ---------------------------------------------------------------
{
  const table = VERIFIER_DEFAULTS.zkGroupingRuleV2FromBlockByEpoch;
  check('5 世代の表は zkVkeyByEpoch と同じ世代の番号を持つ（片方だけに足していない）',
    isDeepStrictEqual(Object.keys(table).sort(), Object.keys(VERIFIER_DEFAULTS.zkVkeyByEpoch).sort()),
    JSON.stringify({ rule: Object.keys(table), vkey: Object.keys(VERIFIER_DEFAULTS.zkVkeyByEpoch) }));
  // 2026-12-09 2回目の攻撃的レビューの S4: 焼き直しの後に zkVkey（最新）だけを替えて世代の行を足し忘れると、表に無い世代は
  //   zkVkey に落ちて pin は通り、規則の表は「分からない」で WARN を出さない。最新の1本は表の最大の世代の値と同じであること。
  const epochNumbers = Object.keys(VERIFIER_DEFAULTS.zkVkeyByEpoch).map(Number);
  const latestEpoch = Math.max(...epochNumbers);
  check('5 zkVkey（最新）は zkVkeyByEpoch の最大の世代の値と同じ（世代の行の足し忘れを止める）',
    epochNumbers.length >= 1 && epochNumbers.every(Number.isSafeInteger)
      && VERIFIER_DEFAULTS.zkVkey === VERIFIER_DEFAULTS.zkVkeyByEpoch[latestEpoch],
    JSON.stringify({ zkVkey: VERIFIER_DEFAULTS.zkVkey, latestEpoch, value: VERIFIER_DEFAULTS.zkVkeyByEpoch[latestEpoch] }));
  // 2026-12-10 焼いた後のレビュー（E-2・S4）: 最大の世代の K は、写しの GM の K（今のゲストに焼いた K）と同じ。
  //   世代 1 の行を 5 や 7 に書き違えても、ほかの歯（合成の表）では止まらなかった。次に焼き直して世代を足すときも、
  //   その世代には焼いた時の K を書く（この歯は「最大の世代の K＝今の GM の K」を見る）。
  check('5 最大の世代の K（zkGroupingRuleV2FromBlockByEpoch）は写しの GM の K と同じ（焼いた K を書き違えていない）',
    table[latestEpoch] === K, JSON.stringify({ latestEpoch, epochK: table[latestEpoch], K }));
  check('5 世代 0（便 GROUP5 より前に焼いたゲスト）は旧い規則だけ（null）',
    isDeepStrictEqual(groupingRuleForEpoch(VERIFIER_DEFAULTS, 0), { known: true, fromBlock: null }));
  check('5 表に無い世代は「分からない」（ツールより新しい世代）',
    isDeepStrictEqual(groupingRuleForEpoch(VERIFIER_DEFAULTS, 99), { known: false, fromBlock: null }));
  let threw = false;
  try { groupingRuleForEpoch({ zkGroupingRuleV2FromBlockByEpoch: { 0: '6' } }, 0); } catch { threw = true; }
  check('5 表の行が「整数か null」でなければ黙って落とさず例外', threw);

  check('5 世代 0 でブロック K−1 を証明: 食い違いなし',
    epochGroupingRuleMismatch(VERIFIER_DEFAULTS, 0, K - 1, K) === null);
  check('5 世代 0 でブロック K を証明: 食い違い（世代は旧い規則・ツールは新しい規則）',
    isDeepStrictEqual(epochGroupingRuleMismatch(VERIFIER_DEFAULTS, 0, K, K), { epochFromBlock: null, toolFromBlock: K }));
  const baked = { zkGroupingRuleV2FromBlockByEpoch: { 0: null, 1: K } };
  check('5 K を焼いた世代 1 で K−1 と K を証明: どちらも食い違いなし',
    epochGroupingRuleMismatch(baked, 1, K - 1, K) === null && epochGroupingRuleMismatch(baked, 1, K, K) === null);
  const later = { zkGroupingRuleV2FromBlockByEpoch: { 1: K + 1 } };
  check('5 世代の K がツールの K と違う（K+1）とブロック K で食い違い',
    isDeepStrictEqual(epochGroupingRuleMismatch(later, 1, K, K), { epochFromBlock: K + 1, toolFromBlock: K }));
  check('5 表に無い世代は警告しない',
    epochGroupingRuleMismatch(VERIFIER_DEFAULTS, 7, K, K) === null);

  const zkInfoFor = (index) => ({ kind: 'proof', currentProofRequired: false,
    epoch: { index, verifier: '0x0000000000000000000000000000000000000001', vkey: VERIFIER_DEFAULTS.zkVkeyByEpoch?.[String(index)] ?? `0x${'11'.repeat(32)}`, guestSourceHash: `0x${'22'.repeat(32)}` } });
  const zkEpochOf = (cfg, blockNum, index) => {
    const report = createReport();
    recordZkpState({ report, cfg, blockNum }, { anomalies: [] }, zkInfoFor(index));
    return report.get('check.stageC.zkEpoch');
  };
  const atK = zkEpochOf(VERIFIER_DEFAULTS, K, 0);
  check('5 段 C: 世代 0 で証明したブロック K の zkEpoch は WARN・理由と両方の K を載せる',
    atK?.status === 'warn' && atK.params.reason === 'epoch_grouping_rule_differs'
      && atK.params.epochGroupingRuleV2FromBlock === null && atK.params.toolGroupingRuleV2FromBlock === K,
    JSON.stringify(atK));
  const beforeK = zkEpochOf(VERIFIER_DEFAULTS, K - 1, 0);
  check('5 段 C: 世代 0 で証明したブロック K−1 の zkEpoch は PASS（理由の欄を足さない）',
    beforeK?.status === 'pass' && !('reason' in beforeK.params), JSON.stringify(beforeK));
  // 2026-12-09（ユーザーの決めた文）: WARN は理由の符号でなく2つの K を載せた文で出す。
  {
    const { messageId } = await import('../src/report.js');
    const { t } = await import('../src/i18n.js');
    const oldOnly = { id: 'check.stageC.zkEpoch', status: 'warn', params: atK?.params ?? {} };
    const differs = { id: 'check.stageC.zkEpoch', status: 'warn',
      params: { reason: 'epoch_grouping_rule_differs', epochGroupingRuleV2FromBlock: K + 1, toolGroupingRuleV2FromBlock: K } };
    const ja = [t('ja')(messageId(oldOnly), oldOnly.params), t('ja')(messageId(differs), differs.params)];
    check('5 段 C の WARN の文: 旧い規則だけの世代は OldOnly・K の違う世代は Differs で、K が文に入る',
      messageId(oldOnly) === 'check.stageC.zkEpochRuleOldOnly' && messageId(differs) === 'check.stageC.zkEpochRuleDiffers'
        && ja[0].includes(`ブロック ${K} からの組分けの規則`)
        && ja[1].includes(`ブロック ${K + 1} から基本5人`) && ja[1].includes(`本ツールの規則（ブロック ${K} から基本5人）`)
        && ['en', 'zh'].every((l) => !/[{}]/.test(t(l)(messageId(oldOnly), oldOnly.params)) && !/[{}]/.test(t(l)(messageId(differs), differs.params)))
        && messageId({ ...oldOnly, status: 'pass' }) === 'check.stageC.zkEpoch',
      JSON.stringify(ja));
  }
  const bakedAtK = zkEpochOf(baked, K, 1);
  check('5 段 C: K を焼いた世代 1 で証明したブロック K の zkEpoch は PASS',
    bakedAtK?.status === 'pass', JSON.stringify(bakedAtK));
}

// ---------------------------------------------------------------
// 6. 2026-12-11 便 GROUP5 の F4（ユーザーの決め「足す」）: その世代の vkey（チェーンから読んだ値）が本ツールの固定値と違えば、
//    段 C の zkEpoch を WARN にする（理由 epoch_vkey_differs・文は3言語・合否は変えない）。同じなら WARN なし。
//    チェーンの値・固定値が読めない・欠けているときは今の動きのまま（「違う」と取り違えない）。
// ---------------------------------------------------------------
{
  const { epochVkeyDiffers } = await import('../src/zkp.js');
  const { messageId } = await import('../src/report.js');
  const { t } = await import('../src/i18n.js');
  const V0 = VERIFIER_DEFAULTS.zkVkeyByEpoch?.['0'];
  const V1 = VERIFIER_DEFAULTS.zkVkeyByEpoch?.['1'];
  const OTHER = `0x${'ab'.repeat(32)}`;
  const HEX = /^0x[0-9a-fA-F]{64}$/;
  check('6 前提: 世代 0 と 1 の固定値があり、互いに違い、最新の1本は世代 1',
    HEX.test(V0) && HEX.test(V1) && V0 !== V1 && V1 === VERIFIER_DEFAULTS.zkVkey);

  // 関数（純粋）
  check('6 関数: 世代 0・1 とも固定値と同じなら null（16進の大文字でも同じ）',
    epochVkeyDiffers(VERIFIER_DEFAULTS, 0, V0) === null && epochVkeyDiffers(VERIFIER_DEFAULTS, 1, V1) === null
      && epochVkeyDiffers(VERIFIER_DEFAULTS, 0, `0x${V0.slice(2).toUpperCase()}`) === null);
  check('6 関数: 世代 0・1 とも違えばその世代の固定値を返す',
    isDeepStrictEqual(epochVkeyDiffers(VERIFIER_DEFAULTS, 0, OTHER), { pinnedVkey: V0, byEpoch: true })
      && isDeepStrictEqual(epochVkeyDiffers(VERIFIER_DEFAULTS, 0, V1), { pinnedVkey: V0, byEpoch: true })
      && isDeepStrictEqual(epochVkeyDiffers(VERIFIER_DEFAULTS, 1, V0), { pinnedVkey: V1, byEpoch: true })
      && isDeepStrictEqual(epochVkeyDiffers(VERIFIER_DEFAULTS, 1, OTHER), { pinnedVkey: V1, byEpoch: true }));
  check('6 関数: 表に無い世代は最新の1本（zkVkey）と比べる（pinnedVkeyForEpoch と同じ）',
    epochVkeyDiffers(VERIFIER_DEFAULTS, 7, V1) === null
      && isDeepStrictEqual(epochVkeyDiffers(VERIFIER_DEFAULTS, 7, OTHER), { pinnedVkey: V1, byEpoch: false }));
  check('6 関数: チェーンの値が読めない（無い・形が違う）ときは null',
    [undefined, null, '', '0x12', V0.slice(0, 65), `${V0}00`, 123, `0x${'zz'.repeat(32)}`]
      .every((value) => epochVkeyDiffers(VERIFIER_DEFAULTS, 0, value) === null));
  check('6 関数: 固定値が読めない（表の行の形が違う・表も zkVkey も無い・cfg が無い）ときは null（例外も投げない）',
    epochVkeyDiffers({ zkVkeyByEpoch: { 0: '0x12' } }, 0, OTHER) === null
      && epochVkeyDiffers({ zkVkeyByEpoch: {} }, 0, OTHER) === null
      && epochVkeyDiffers({}, 0, OTHER) === null && epochVkeyDiffers(null, 0, OTHER) === null);
  check('6 関数: 世代の番号が0以上の安全な整数でない（文字列・負・小数・NaN・無い）ときは null（反証 F-6）',
    ['0', '1', -1, 1.5, Number.NaN, undefined, null, 2 ** 53]
      .every((index) => epochVkeyDiffers(VERIFIER_DEFAULTS, index, OTHER) === null));

  // 段 C（recordZkpState）。本物と変異の両方に同じ歯を当てる。
  const zkInfoWith = (index, vkey) => ({ kind: 'proof', currentProofRequired: false,
    epoch: { index, verifier: '0x0000000000000000000000000000000000000001', vkey, guestSourceHash: `0x${'22'.repeat(32)}` } });
  const reportOf = (record, cfg, blockNum, index, vkey) => {
    const report = createReport();
    record({ report, cfg, blockNum }, { anomalies: [] }, zkInfoWith(index, vkey));
    return report;
  };
  const withoutZkEpoch = (report) => report.list().filter((e) => e.id !== 'check.stageC.zkEpoch')
    .map((e) => `${e.id}:${e.status}`).join(',');
  const JA = 'この世代の vkey が、本ツールが固定している値と違います。この世代の組分けの規則を判定できません。';
  const EN = 'The vkey of this epoch differs from the value pinned in this tool. The grouping rule of this epoch cannot be determined.';
  const ZH = '此世代的 vkey 与本工具固定的值不同。无法判定此世代的分组规则。';
  const stageCTeeth = (record, msgId = messageId) => {
    const out = [];
    const tooth = (name, condition, detail = '') => out.push({ name, ok: Boolean(condition), detail });
    const zkEpoch = (report) => report.get('check.stageC.zkEpoch');
    const a = reportOf(record, VERIFIER_DEFAULTS, OLD, 0, V0);
    tooth('6 段 C: 世代 0・固定値と同じ・ブロック K−1 は PASS（理由なし）',
      zkEpoch(a)?.status === 'pass' && !('reason' in zkEpoch(a).params), JSON.stringify(zkEpoch(a)));
    const b = reportOf(record, VERIFIER_DEFAULTS, K, 0, V0);
    tooth('6 段 C: 世代 0・固定値と同じ・ブロック K は今までどおり規則の WARN',
      zkEpoch(b)?.status === 'warn' && zkEpoch(b).params.reason === 'epoch_grouping_rule_differs', JSON.stringify(zkEpoch(b)));
    for (const [label, blockNum] of [['K−1', OLD], ['K', K]]) {
      const c = reportOf(record, VERIFIER_DEFAULTS, blockNum, 0, OTHER);
      const e = zkEpoch(c);
      tooth(`6 段 C: 世代 0・固定値と違う・ブロック ${label} は WARN（epoch_vkey_differs・固定値つき・規則の欄なし）`,
        e?.status === 'warn' && e.params.reason === 'epoch_vkey_differs' && e.params.pinnedVkey === V0
          && e.params.pinnedByEpoch === true && e.params.vkey === OTHER
          && !('epochGroupingRuleV2FromBlock' in e.params) && !('toolGroupingRuleV2FromBlock' in e.params),
        JSON.stringify(e));
      tooth(`6 段 C: 世代 0・固定値と違う・ブロック ${label}: WARN は1つだけ（zkEpoch の行も1つ）`,
        c.list().filter((x) => x.status === 'warn').length === 1
          && c.list().filter((x) => x.id === 'check.stageC.zkEpoch').length === 1, JSON.stringify(c.list()));
      tooth(`6 段 C: 世代 0・固定値と違う・ブロック ${label}: ほかの検査の結果は同じ（合否を変えない）`,
        withoutZkEpoch(c) === withoutZkEpoch(reportOf(record, VERIFIER_DEFAULTS, blockNum, 0, V0)));
      tooth(`6 段 C の文: 世代 0・ブロック ${label} の WARN は3言語ともユーザーに見せた文のまま`,
        msgId(e ?? {}) === 'check.stageC.zkEpochVkeyDiffers'
          && t('ja')(msgId(e ?? {}), e?.params ?? {}) === JA && t('en')(msgId(e ?? {}), e?.params ?? {}) === EN
          && t('zh')(msgId(e ?? {}), e?.params ?? {}) === ZH,
        JSON.stringify([msgId(e ?? {}), t('ja')(msgId(e ?? {}), e?.params ?? {})]));
    }
    for (const [label, blockNum] of [['K−1', OLD], ['K', K]]) {
      const same = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, blockNum, 1, V1));
      tooth(`6 段 C: 世代 1・固定値と同じ・ブロック ${label} は PASS（WARN なし）`,
        same?.status === 'pass' && !('reason' in same.params), JSON.stringify(same));
      const diff = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, blockNum, 1, V0));
      tooth(`6 段 C: 世代 1・固定値と違う（世代 0 の値）・ブロック ${label} は WARN（epoch_vkey_differs・世代 1 の固定値）`,
        diff?.status === 'warn' && diff.params.reason === 'epoch_vkey_differs' && diff.params.pinnedVkey === V1
          && diff.params.pinnedByEpoch === true && msgId(diff) === 'check.stageC.zkEpochVkeyDiffers', JSON.stringify(diff));
    }
    // 反証 F-2: 表に無い世代（本番の表は追記だけなので、世代 1 の後に別のゲストが積まれるのは世代 2 以降）。
    for (const [label, blockNum] of [['K−1', OLD], ['K', K]]) {
      const unknownDiff = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, blockNum, 2, OTHER));
      tooth(`6 段 C: 表に無い世代 2・最新の固定値と違う・ブロック ${label} は WARN（epoch_vkey_differs・zkVkey・pinnedByEpoch=false）`,
        unknownDiff?.status === 'warn' && unknownDiff.params.reason === 'epoch_vkey_differs'
          && unknownDiff.params.pinnedVkey === V1 && unknownDiff.params.pinnedByEpoch === false
          && msgId(unknownDiff) === 'check.stageC.zkEpochVkeyDiffers', JSON.stringify(unknownDiff));
      const unknownSame = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, blockNum, 2, V1));
      tooth(`6 段 C: 表に無い世代 2・最新の固定値と同じ・ブロック ${label} は PASS（WARN なし）`,
        unknownSame?.status === 'pass' && !('reason' in unknownSame.params), JSON.stringify(unknownSame));
    }
    const missingOld = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, OLD, 0, undefined));
    const missingK = zkEpoch(reportOf(record, VERIFIER_DEFAULTS, K, 0, undefined));
    tooth('6 段 C: チェーンの vkey が欠けたら今の動きのまま（K−1 は PASS・K は規則の WARN）',
      missingOld?.status === 'pass' && !('reason' in missingOld.params)
        && missingK?.status === 'warn' && missingK.params.reason === 'epoch_grouping_rule_differs',
      JSON.stringify([missingOld, missingK]));
    const unpinned = zkEpoch(reportOf(record, { zkGroupingRuleV2FromBlockByEpoch: { 0: null, 1: K } }, K, 1, OTHER));
    tooth('6 段 C: 固定値が読めない設定（表も zkVkey も無い）では今の動きのまま（WARN なし）',
      unpinned?.status === 'pass', JSON.stringify(unpinned));
    tooth('6 段 C の文: PASS の zkEpoch と規則の WARN の文は今までどおり',
      msgId({ id: 'check.stageC.zkEpoch', status: 'pass', params: {} }) === 'check.stageC.zkEpoch'
        && msgId(zkEpoch(b) ? { id: 'check.stageC.zkEpoch', ...zkEpoch(b) } : {}) === 'check.stageC.zkEpochRuleOldOnly');
    return out;
  };
  // report.get が id を返さないときのために、messageId へは id を付けて渡す。
  const withId = (fn) => (entry) => fn(entry && !entry.id ? { id: 'check.stageC.zkEpoch', ...entry } : entry);
  for (const tooth of stageCTeeth(recordZkpState, withId(messageId))) check(tooth.name, tooth.ok, tooth.detail);

  // 変異: どれも上の歯のどれかが赤になる（殺される）こと。
  const killed = (teeth) => teeth.some((tooth) => !tooth.ok);
  const resultsMutants = [
    ['f4-m1-no-vkey-check', [['const vkeyDiff = epochVkeyDiffers(ctx.cfg, zkInfo.epoch.index, zkInfo.epoch.vkey);', 'const vkeyDiff = null;', 1]]],
    ['f4-m2-rule-wins', [['const ruleMismatch = vkeyDiff ? null\n      : epochGroupingRuleMismatch(', 'const ruleMismatch = false ? null\n      : epochGroupingRuleMismatch(', 1]]],
    ['f4-m3-pass-on-diff', [["report.check('check.stageC.zkEpoch', vkeyDiff || ruleMismatch ? 'warn' : 'pass', {", "report.check('check.stageC.zkEpoch', ruleMismatch ? 'warn' : 'pass', {", 1]]],
    // 反証 F-2 の x8: 表にある世代だけ比べる。
    ['f4-m8-table-epochs-only', [['const vkeyDiff = epochVkeyDiffers(ctx.cfg, zkInfo.epoch.index, zkInfo.epoch.vkey);', 'const vkeyDiff = ((d) => (d?.byEpoch ? d : null))(epochVkeyDiffers(ctx.cfg, zkInfo.epoch.index, zkInfo.epoch.vkey));', 1]]],
  ];
  for (const [tag, replacements] of resultsMutants) {
    const mutant = await loadMutant('src/stages/results.js', replacements, tag);
    check(`6 変異 ${tag} は歯に殺される`, killed(stageCTeeth(mutant.recordZkpState, withId(messageId))));
  }
  const zkpMutants = [
    ['f4-m4-unreadable-chain-differs', [["  if (typeof chainVkey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(chainVkey)) return null;\n  let pinned;", '  let pinned;', 1]]],
    ['f4-m5-case-sensitive', [['return pinned.vkey.toLowerCase() === chainVkey.toLowerCase()', 'return pinned.vkey === chainVkey', 1]]],
    ['f4-m9-unknown-epoch-silent', [['  if (typeof pinned.vkey !== \'string\' || !/^0x[0-9a-fA-F]{64}$/.test(pinned.vkey)) return null;\n', '  if (!pinned.byEpoch) return null;\n  if (typeof pinned.vkey !== \'string\' || !/^0x[0-9a-fA-F]{64}$/.test(pinned.vkey)) return null;\n', 1]]],
    ['f4-m10-no-epoch-guard', [['  if (!Number.isSafeInteger(epochIndex) || epochIndex < 0) return null;\n', '', 1]]],
    ['f4-m6-unreadable-pin-differs', [["  if (typeof pinned.vkey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(pinned.vkey)) return null;\n", '  if (typeof pinned.vkey !== \'string\') return { pinnedVkey: null, byEpoch: pinned.byEpoch };\n', 1]]],
  ];
  for (const [tag, replacements] of zkpMutants) {
    const mutant = await loadMutant('src/zkp.js', replacements, tag);
    const probe = (fn) => { try { return fn(); } catch { return 'threw'; } };
    const pureTeeth = [
      probe(() => mutant.epochVkeyDiffers(VERIFIER_DEFAULTS, 0, V0)) === null,
      probe(() => mutant.epochVkeyDiffers(VERIFIER_DEFAULTS, 0, `0x${V0.slice(2).toUpperCase()}`)) === null,
      [undefined, null, '', '0x12', 123].every((value) => probe(() => mutant.epochVkeyDiffers(VERIFIER_DEFAULTS, 0, value)) === null),
      probe(() => mutant.epochVkeyDiffers({}, 0, OTHER)) === null,
      probe(() => mutant.epochVkeyDiffers({ zkVkeyByEpoch: { 0: '0x12' } }, 0, OTHER)) === null,
      isDeepStrictEqual(probe(() => mutant.epochVkeyDiffers(VERIFIER_DEFAULTS, 7, OTHER)), { pinnedVkey: V1, byEpoch: false }),
      ['0', -1, 1.5].every((index) => probe(() => mutant.epochVkeyDiffers(VERIFIER_DEFAULTS, index, OTHER)) === null),
    ];
    check(`6 変異 ${tag} は歯に殺される`, pureTeeth.some((ok) => !ok));
  }
  // 反証 F-3: この WARN だけはまとめの ⚠ 行の詳細を300字で切らない（比べた固定値の全体を見せる・文は足さない）。
  const { warnDetailLimit } = await import('../src/report.js');
  const detailTeeth = (fn) => [
    fn({ id: 'check.stageC.zkEpoch', status: 'warn', params: { reason: 'epoch_vkey_differs' } }) === Infinity,
    fn({ id: 'check.stageA.registrationCount', status: 'warn', params: {} }) === Infinity,
    fn({ id: 'check.stageC.zkEpoch', status: 'warn', params: { reason: 'epoch_grouping_rule_differs' } }) === 300,
    fn({ id: 'check.stageC.zkEpoch', status: 'pass', params: {} }) === 300,
    fn({ id: 'check.stageC.other', status: 'warn', params: { reason: 'epoch_vkey_differs' } }) === 300,
  ];
  check('6 まとめ: epoch_vkey_differs の ⚠ 行の詳細は切らない・ほかは今までどおり（再登録は Infinity・既定 300）',
    detailTeeth(warnDetailLimit).every(Boolean), JSON.stringify(detailTeeth(warnDetailLimit)));
  const detailMutant = await loadMutant('src/report.js',
    [["  if (entry?.id === 'check.stageC.zkEpoch' && entry.params?.reason === 'epoch_vkey_differs') return Infinity;\n", '', 1]], 'f4-m11-detail-cut');
  check('6 変異 f4-m11-detail-cut は歯に殺される', detailTeeth(detailMutant.warnDetailLimit).some((ok) => !ok));
  const reportMutant = await loadMutant('src/report.js',
    [["      && entry.params?.reason === 'epoch_vkey_differs') {", "      && entry.params?.reason === 'epoch_vkey_differs_x') {", 1]], 'f4-m7-no-message');
  check('6 変異 f4-m7-no-message は歯に殺される', killed(stageCTeeth(recordZkpState, withId(reportMutant.messageId))));
  cleanupSync();
}

const leftovers = (await fsp.readdir(path.join(verifierRoot, 'src/stages')))
  .concat(await fsp.readdir(path.join(verifierRoot, 'src')))
  .filter((name) => name.startsWith('.group5-mutant-'));
check('後片付け: 変異の写しを src/ に残していない', leftovers.length === 0, JSON.stringify(leftovers));

console.log(`\ngroup5-rule-switch-unit: K=${K} ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('group5-rule-switch-unit: ALL PASSED');
