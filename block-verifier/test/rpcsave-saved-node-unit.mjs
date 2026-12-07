// 便 RPCSAVE（2026-12-01）: 接続に成功したノード（Alchemy・Infura のキーつきの URL と独自 URL）を
// verifier-config.json に保存し、次回のノード選択で「保存したノードを使う」を最初の選択肢にする。
// 保存が1件ならそのまま接続、複数なら次の選択肢で選ぶ。保存は接続の成功の後だけ・ファイルは 0600。
// 一覧の表示は鍵の末尾4字だけ（ほかは今の伏せ字）。非対話（--rpc・--non-interactive）は変えない。
// 外部通信なし（接続は代役）・.env を読まない。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t as makeTranslator, SUPPORTED_LANGS } from '../src/i18n.js';
import { displayRpcUrl } from '../src/rpc-privacy.js';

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

const temp = mkdtempSync(join(tmpdir(), 'bv-rpcsave-'));
const POSIX = process.platform !== 'win32';
const ALCHEMY_KEY = 'alchemyKeyAAAA1111zzWX';
const INFURA_KEY = '0123456789abcdef0123456789ab9f3c';
const ALCHEMY_URL = `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`;
const INFURA_URL = `https://mainnet.infura.io/v3/${INFURA_KEY}`;
const CUSTOM_URL = 'https://rpc.example.test/private/SECRETPATHTOKEN';
const PUBLIC_URL = 'https://ethereum-rpc.publicnode.com';

eq([...SUPPORTED_LANGS].sort(), ['en', 'ja', 'zh'], 'three languages');

const TEXT = {
  ja: { option: '保存したノードを使う', section: '保存したノード', prompt: '保存したノードを選んでください。',
    alchemy: 'Alchemy（キー末尾 …zzWX）', infura: 'Infura（キー末尾 …9f3c）', custom: 'カスタム https://rpc.example.test/…',
    saved: (p, path) => `${p} の API キーつきの RPC を ${path} に保存しました（次回から選択肢に表示されます。RPCの選択自体は毎回行います）。` },
  en: { option: 'Use a saved node', section: 'Saved nodes', prompt: 'Choose a saved node:',
    alchemy: 'Alchemy (key ending …zzWX)', infura: 'Infura (key ending …9f3c)', custom: 'Custom https://rpc.example.test/…',
    saved: (p, path) => `RPC with your ${p} API key saved to ${path} (it will appear as an option next time; you still choose an RPC each run).` },
  zh: { option: '使用已保存的节点', section: '已保存的节点', prompt: '请选择已保存的节点：',
    alchemy: 'Alchemy（密钥末尾 …zzWX）', infura: 'Infura（密钥末尾 …9f3c）', custom: '自定义 https://rpc.example.test/…',
    saved: (p, path) => `已将带有 ${p} API 密钥的 RPC 保存到 ${path}（下次会显示为选项；每次仍需自行选择 RPC）。` },
};

// 対話の代役: choice/text に決めた答えを順に返し、出した一覧・見出し・行を記録する。
function harness(lang, answers, { connectOk = () => true } = {}) {
  const t = makeTranslator(lang);
  const log = { menus: [], prompts: [], texts: [], sections: [], lines: [], connects: [] };
  const queue = [...answers];
  const prompts = {
    isInteractive: true,
    choice: async (message, items) => { log.prompts.push(message); log.menus.push(items); const a = queue.shift(); assert.ok(typeof a === 'number' || (a && typeof a === 'object'), `unexpected choice: ${message}`); return a; },
    text: async (message, options) => { log.texts.push([message, options?.secret === true]); const a = queue.shift(); assert.equal(typeof a, 'string', `unexpected text: ${message}`); return a; },
  };
  const ui = { t, println: (s) => log.lines.push(String(s)), warn: (s) => log.lines.push(String(s)), section: (s) => log.sections.push(s) };
  const connect = async (_cfg, _ui, urls) => { log.connects.push(urls); return connectOk(urls) ? { urls } : null; };
  return { t, log, prompts, ui, connect, rest: queue };
}

const fileOf = (name) => join(temp, `${name}.json`);
const savedIn = (path) => existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')).customRpcs ?? []) : [];
const modeOf = (path) => statSync(path).mode & 0o777;
const freshCfg = (name, customRpcs = []) => ({ flags: {}, rpcUrls: null, rpcPresets: [{ url: PUBLIC_URL }], customRpcs: [...customRpcs], savedConfigPath: fileOf(name) });

const real = await load('../src/index.js');
const realConfig = await load('../src/config.js');

// ---------------------------------------------------------------
// 1. 表示の名前（savedRpcLabel）: 鍵は末尾4字だけ・ほかは伏せ字
// ---------------------------------------------------------------
for (const lang of SUPPORTED_LANGS) {
  const t = makeTranslator(lang);
  eq(real.savedRpcLabel(ALCHEMY_URL, t), TEXT[lang].alchemy, `${lang}: Alchemy label`);
  eq(real.savedRpcLabel(INFURA_URL, t), TEXT[lang].infura, `${lang}: Infura label`);
  eq(real.savedRpcLabel(CUSTOM_URL, t), TEXT[lang].custom, `${lang}: custom label is redacted`);
}
{
  const t = makeTranslator('ja');
  for (const url of [ALCHEMY_URL, INFURA_URL, CUSTOM_URL]) {
    const label = real.savedRpcLabel(url, t);
    ok(!label.includes(ALCHEMY_KEY) && !label.includes(INFURA_KEY) && !label.includes('SECRETPATHTOKEN'), `label hides the secret: ${label}`);
  }
  eq(real.savedRpcLabel(PUBLIC_URL, t), `カスタム ${PUBLIC_URL}`, 'URL without private parts is shown as is');
  // 鍵の形でないもの（短い・余計な欄・別のホスト・http）は伏せ字の決まりに任せる
  eq(real.savedRpcLabel('https://eth-mainnet.g.alchemy.com/v2/abc', t), 'カスタム https://eth-mainnet.g.alchemy.com/…', 'short key is not tailed');
  eq(real.savedRpcLabel(`${ALCHEMY_URL}?token=X`, t), 'カスタム https://eth-mainnet.g.alchemy.com/…', 'query is not tailed');
  eq(real.savedRpcLabel(`${ALCHEMY_URL}/extra`, t), 'カスタム https://eth-mainnet.g.alchemy.com/…', 'extra path is not tailed');
  eq(real.savedRpcLabel(`https://user:pw@eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`, t), 'カスタム https://eth-mainnet.g.alchemy.com/…', 'userinfo is not tailed');
  eq(real.savedRpcLabel(`http://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`, t), 'カスタム http://eth-mainnet.g.alchemy.com/…', 'http is not tailed');
  eq(real.savedRpcLabel(`https://eth-mainnet.g.alchemy.com.evil.test/v2/${ALCHEMY_KEY}`, t), 'カスタム https://eth-mainnet.g.alchemy.com.evil.test/…', 'look-alike host is not tailed');
  eq(real.savedRpcLabel(`https://mainnet.infura.io/v2/${INFURA_KEY}`, t), 'カスタム https://mainnet.infura.io/…', 'wrong version path is not tailed');
  eq(real.savedRpcLabel('not a url', t), `カスタム ${displayRpcUrl('not a url')}`, 'unparsable URL goes to displayRpcUrl');
  // providerRpcUrl が作った URL の末尾（encodeURIComponent した鍵も元の鍵の末尾）
  eq(real.savedRpcLabel(real.providerRpcUrl('alchemy', ' key+with/slash9Z '), t), 'カスタム https://eth-mainnet.g.alchemy.com/…', 'key that decodes to a slash is not tailed');
  eq(real.savedRpcLabel(real.providerRpcUrl('infura', ' spaced key 77QQ '), t), 'Infura（キー末尾 …77QQ）', 'encoded key tail is the decoded tail');
}

// ---------------------------------------------------------------
// 2. 保存が無いときは今の4択のまま（publicnode・Alchemy・Infura・カスタム）
// ---------------------------------------------------------------
for (const lang of SUPPORTED_LANGS) {
  const h = harness(lang, [1, ALCHEMY_KEY]);
  const cfg = freshCfg(`none-${lang}`);
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.menus[0], ['main.rpcPublicnode', 'main.rpcAlchemy', 'main.rpcInfura', 'main.rpcCustomOption'].map((k) => h.t(k)), `${lang}: four options without saved nodes`);
  eq(h.log.texts, [[h.t('main.rpcApiKey', { provider: 'Alchemy' }), true]], `${lang}: key is a secret input`);
  eq(chain, { urls: [ALCHEMY_URL] }, `${lang}: connected with the key`);
  // 3. 接続に成功したキーは保存し、保存の一行を出す（鍵そのものは出さない）
  eq(savedIn(cfg.savedConfigPath), [ALCHEMY_URL], `${lang}: key saved after success`);
  eq(cfg.customRpcs, [ALCHEMY_URL], `${lang}: cfg updated`);
  eq(h.log.lines, [TEXT[lang].saved('Alchemy', cfg.savedConfigPath)], `${lang}: one saved line`);
  ok(!h.log.lines.join('').includes(ALCHEMY_KEY), `${lang}: key not printed`);
  if (POSIX) eq(modeOf(cfg.savedConfigPath), 0o600, `${lang}: file is 0600`);
}

// Infura も同じ。カスタムは今の rpcCustomSaved の一行。
{
  const h = harness('ja', [2, INFURA_KEY]);
  const cfg = freshCfg('infura');
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(savedIn(cfg.savedConfigPath), [INFURA_URL], 'Infura key saved');
  eq(h.log.lines, [TEXT.ja.saved('Infura', cfg.savedConfigPath)], 'Infura saved line');
}
{
  const h = harness('ja', [3, `  ${CUSTOM_URL}  `]);
  const cfg = freshCfg('custom');
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.texts, [[h.t('main.rpcCustomUrl'), true]], 'custom: only the URL input (no saved sub-list)');
  eq(h.log.menus.length, 1, 'custom: no second menu');
  eq(savedIn(cfg.savedConfigPath), [CUSTOM_URL], 'custom URL saved (trimmed)');
  eq(h.log.lines, [h.t('main.rpcCustomSaved', { path: cfg.savedConfigPath })], 'custom saved line unchanged');
  ok(!h.log.lines.join('').includes('SECRETPATHTOKEN'), 'custom URL not printed');
}

// ---------------------------------------------------------------
// 4. 接続に失敗した URL は保存しない（カスタムも）・一覧へ戻る
// ---------------------------------------------------------------
{
  const h = harness('ja', [1, 'badKeyXXXXXXXX', 3, 'https://bad.example.test/x/TOKEN', 0, 0],
    { connectOk: (urls) => urls[0] === PUBLIC_URL });
  const cfg = freshCfg('fail');
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(chain, { urls: [PUBLIC_URL] }, 'eventually connected to publicnode');
  eq(existsSync(cfg.savedConfigPath), false, 'failed key and failed custom URL are not saved');
  eq(cfg.customRpcs, [], 'cfg not changed by failures');
  eq(h.log.lines.filter((l) => l.includes(cfg.savedConfigPath)), [], 'no saved line after failures');
  eq(h.log.menus.map((m) => m.length), [4, 4, 4, 2], 'menus return to four options after failures');
}
// publicnode・保存済みは保存しない
{
  const h = harness('ja', [0, 0]);
  const cfg = freshCfg('public');
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(existsSync(cfg.savedConfigPath), false, 'publicnode is not saved');
}

// ---------------------------------------------------------------
// 5. 保存が1件: 最初の選択肢が「保存したノードを使う」で、選べばそのまま接続
// ---------------------------------------------------------------
for (const lang of SUPPORTED_LANGS) {
  const h = harness(lang, [0]);
  const cfg = freshCfg(`one-${lang}`, [INFURA_URL]);
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.menus[0], [TEXT[lang].option, ...['main.rpcPublicnode', 'main.rpcAlchemy', 'main.rpcInfura', 'main.rpcCustomOption'].map((k) => h.t(k))], `${lang}: saved option is first`);
  eq(h.log.menus.length, 1, `${lang}: one saved node connects without a second choice`);
  eq(h.log.connects, [[INFURA_URL]], `${lang}: connects to the saved node`);
  eq(chain, { urls: [INFURA_URL] }, `${lang}: chain returned`);
  eq(h.log.texts, [], `${lang}: no key input`);
  eq(h.log.lines, [], `${lang}: no saved line when reusing`);
  eq(existsSync(cfg.savedConfigPath), false, `${lang}: reuse does not rewrite the file`);
}
// 保存があっても他の4択は1つずつずれて今までどおり動く
{
  const h = harness('ja', [2, ALCHEMY_KEY]);
  const cfg = freshCfg('shift', [INFURA_URL]);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.connects, [[ALCHEMY_URL]], 'second option is Alchemy when a saved node exists');
  eq(savedIn(cfg.savedConfigPath), [INFURA_URL, ALCHEMY_URL], 'new key appended after the saved one');
}
{
  const h = harness('ja', [1, 0]);
  const cfg = freshCfg('shift-public', [INFURA_URL]);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.sections.includes(h.t('main.publicnodeTitle')), true, 'publicnode explanation after the shift');
  eq(h.log.connects, [[PUBLIC_URL]], 'first option after the saved one is publicnode');
}
// 同じキーをもう一度入れても二重に保存しない
{
  const h = harness('ja', [2, ALCHEMY_KEY]);
  const cfg = freshCfg('dup', [ALCHEMY_URL]);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(cfg.customRpcs, [ALCHEMY_URL], 'duplicate not appended');
  eq(h.log.lines, [], 'no saved line for a duplicate');
}

// ---------------------------------------------------------------
// 6. 保存が複数: 次の選択肢で選ぶ（表示は末尾4字・伏せ字）
// ---------------------------------------------------------------
for (const lang of SUPPORTED_LANGS) {
  const saved = [ALCHEMY_URL, INFURA_URL, CUSTOM_URL];
  for (let pick = 0; pick < saved.length; pick++) {
    const h = harness(lang, [0, pick]);
    const cfg = freshCfg(`many-${lang}-${pick}`, saved);
    const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
    eq(h.log.menus[1], [TEXT[lang].alchemy, TEXT[lang].infura, TEXT[lang].custom], `${lang}: saved list labels`);
    eq(h.log.prompts[1], TEXT[lang].prompt, `${lang}: saved list prompt`);
    eq(h.log.sections, [h.t('main.sectionNode'), TEXT[lang].section], `${lang}: saved list heading`);
    eq(h.log.connects, [[saved[pick]]], `${lang}: connects to the picked node ${pick}`);
    eq(chain, { urls: [saved[pick]] }, `${lang}: chain returned ${pick}`);
    const shown = h.log.menus.flat().join('\n') + h.log.lines.join('\n');
    ok(!shown.includes(ALCHEMY_KEY) && !shown.includes(INFURA_KEY) && !shown.includes('SECRETPATHTOKEN'), `${lang}: no secret shown`);
  }
}
// 保存したノードへの接続に失敗したら一覧へ戻る（保存は消さない）
{
  const h = harness('ja', [0, 1, 0, 0], { connectOk: (urls) => urls[0] !== INFURA_URL });
  const cfg = freshCfg('saved-fail', [ALCHEMY_URL, INFURA_URL]);
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.connects, [[INFURA_URL], [ALCHEMY_URL]], 'failed saved node, then another saved node');
  eq(chain, { urls: [ALCHEMY_URL] }, 'connected to the other saved node');
  eq(cfg.customRpcs, [ALCHEMY_URL, INFURA_URL], 'saved list kept after a failure');
}

// ---------------------------------------------------------------
// 6b. 便 RPCDEL（2026-12-07）: 保存が複数の2段目で「-1,2」＝1を削除して2を採用。削除だけなら選び直す。
//     壊れた入力は何も消さず聞き直す。ほかの項目・lang は残り・ファイルは 0600 のまま・鍵は出さない。
// ---------------------------------------------------------------
const promptsMod = await load('../src/prompts.js');
{
  const parse = promptsMod.parseSelectionWithRemoval;
  eq(parse('2', 3), { pick: 1, remove: [] }, 'parse: plain number adopts');
  eq(parse(' 3 ', 3), { pick: 2, remove: [] }, 'parse: spaces ignored');
  eq(parse('-1,2', 3), { pick: 1, remove: [0] }, 'parse: -1,2');
  eq(parse('2,-1', 3), { pick: 1, remove: [0] }, 'parse: order free');
  eq(parse('-3, -1', 3), { pick: null, remove: [0, 2] }, 'parse: several removals, no adoption');
  eq(parse('-1,-2,-3', 3), { pick: null, remove: [0, 1, 2] }, 'parse: remove all');
  eq(parse('－１，２', 3), { pick: 1, remove: [0] }, 'parse: full-width digits, minus and comma');
  eq(parse('-2', 2), { pick: null, remove: [1] }, 'parse: removal only');
  for (const bad of ['0', '-0', '4', '-4', '1,2', '-1,-1', '-1,1', '1,-1', '-1,', ',2', '-1,,2', 'a', '-a', '1.5', '--1', '+1', '- 1', '-1 2', '1e1', '', '   ', '99999999999']) {
    eq(parse(bad, 3), null, `parse: invalid ${JSON.stringify(bad)}`);
  }
  eq(parse('1', 0), null, 'parse: no items');
}

const SAVED3 = [ALCHEMY_URL, INFURA_URL, CUSTOM_URL];
const writeSaved = (name, extra = {}) => {
  const path = fileOf(name);
  writeFileSync(path, JSON.stringify({ lang: 'en', customRpcs: SAVED3, ...extra }, null, 2) + '\n', { mode: 0o600 });
  return path;
};
const fileJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
// 画面の代役: 保存の一覧の答えに { pick, remove }（0起点）を返す
for (const lang of SUPPORTED_LANGS) {
  const h = harness(lang, [0, { pick: 1, remove: [0] }]);
  const cfg = { ...freshCfg(`del-${lang}`, SAVED3), savedConfigPath: writeSaved(`del-${lang}`) };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(chain, { urls: [INFURA_URL] }, `${lang}: -1,2 adopts the second of the original list`);
  eq(h.log.connects, [[INFURA_URL]], `${lang}: connects to the adopted node only`);
  eq(fileJson(cfg.savedConfigPath), { lang: 'en', customRpcs: [INFURA_URL, CUSTOM_URL] }, `${lang}: only the deleted node is gone; lang kept`);
  eq(cfg.customRpcs, [INFURA_URL, CUSTOM_URL], `${lang}: cfg follows the file`);
  if (POSIX) eq(modeOf(cfg.savedConfigPath), 0o600, `${lang}: file stays 0600`);
  eq(h.log.lines, [h.t('main.rpcSavedRemoved', { count: 1 })], `${lang}: one removal line`);
  const shown = h.log.menus.flat().join('\n') + h.log.lines.join('\n') + h.log.prompts.join('\n');
  ok(!shown.includes(ALCHEMY_KEY) && !shown.includes(INFURA_KEY) && !shown.includes('SECRETPATHTOKEN'), `${lang}: no secret shown`);
}
// 削除だけ: 残りが2件以上なら最初の選択へ戻り、残りで選び直せる
{
  const h = harness('ja', [0, { pick: null, remove: [0] }, 0, 1]);
  const cfg = { ...freshCfg('del-only', SAVED3), savedConfigPath: writeSaved('del-only') };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.menus[3], [TEXT.ja.infura, TEXT.ja.custom], 'removal only: the list is shown again without the deleted node');
  eq(chain, { urls: [CUSTOM_URL] }, 'removal only: pick from the rest');
  eq(fileJson(cfg.savedConfigPath).customRpcs, [INFURA_URL, CUSTOM_URL], 'removal only: file updated');
}
// 削除だけで1件になれば、最初の選択の「保存したノードを使う」は1件の接続になる
{
  const h = harness('ja', [0, { pick: null, remove: [0, 2] }, 0]);
  const cfg = { ...freshCfg('del-to-one', SAVED3), savedConfigPath: writeSaved('del-to-one') };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(chain, { urls: [INFURA_URL] }, 'two removed: the remaining one connects directly');
  eq(h.log.lines[0], h.t('main.rpcSavedRemoved', { count: 2 }), 'two removed line');
}
// 全部消す: 保存なしの通常の選択に戻り、customRpcs の欄はファイルから消える（lang は残る）
{
  const h = harness('ja', [0, { pick: null, remove: [0, 1, 2] }, 0, 0]);
  const cfg = { ...freshCfg('del-all', SAVED3), savedConfigPath: writeSaved('del-all') };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.lines.slice(0, 2), [h.t('main.rpcSavedRemoved', { count: 3 }), h.t('main.rpcSavedAllRemoved')], 'remove all: both lines');
  eq(h.log.menus[2].length, 4, 'remove all: back to the four normal options');
  eq(chain, { urls: [PUBLIC_URL] }, 'remove all: normal selection continues');
  eq(fileJson(cfg.savedConfigPath), { lang: 'en' }, 'remove all: customRpcs removed, lang kept');
}
// 保存に失敗したら何も消さない（cfg も変えない）・警告は鍵を伏せる（書き込み先が無いディレクトリ）
{
  const path = join(temp, 'no-such-dir', 'verifier-config.json');
  const h = harness('ja', [0, { pick: 0, remove: [1] }, 0, 0]);
  const cfg = { ...freshCfg('del-fail', SAVED3), savedConfigPath: path };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(cfg.customRpcs, SAVED3, 'save failure: cfg unchanged');
  eq(existsSync(path), false, 'save failure: nothing written');
  ok(h.log.lines.length >= 1 && h.log.lines.every((l) => !l.includes(ALCHEMY_KEY) && !l.includes('SECRETPATHTOKEN')), 'save failure: no key in the warning');
  ok(h.log.lines[0].includes('ENOENT'), 'save failure: the OS error is shown');
  ok(!h.log.lines.includes(h.t('main.rpcSavedRemoved', { count: 1 })), 'save failure: no success line');
  eq(chain, { urls: [ALCHEMY_URL] }, 'save failure: the run continues from the top menu with the list intact');
}
// 保存が1件のときの1段目・番号だけの採用は今までどおり（2段目に削除の入力は出ない）
{
  const h = harness('ja', [0]);
  await real.setupChain(freshCfg('del-one-unchanged', [INFURA_URL]), h.ui, h.prompts, h.connect);
  eq(h.log.menus.length, 1, 'one saved node: no second menu');
}
// 本物の prompts: 文言・壊れた入力の聞き直し・番号だけの戻り値
{
  const { spawn } = await import('node:child_process');
  const promptsUrl = new URL('../src/prompts.js', import.meta.url).href;
  // 実 prompts を別プロセスで動かし、標準入力へ1行ずつ間をあけて答えを流す（画面の出力と戻り値を見る）。
  const run = (input, count, options = {}) => new Promise((resolve, reject) => {
    const script = `const { createPrompts } = await import(${JSON.stringify(promptsUrl)});
const p = createPrompts(); const items = Array.from({ length: ${count} }, (_, i) => 'item' + (i + 1));
const result = await p.choice('Q', items, ${JSON.stringify(options)}); p.close(); console.log('\\nRESULT:' + JSON.stringify(result));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`prompts probe timeout: ${out}`)); }, 20000);
    child.on('close', () => {
      clearTimeout(timer);
      const m = out.match(/^RESULT:(.*)$/m);
      if (!m) return reject(new Error(`prompts probe printed no result: ${out}`));
      resolve({ result: JSON.parse(m[1]), out });
    });
    (async () => {
      for (const line of input.split('\n').filter((l, i, all) => i < all.length - 1 || l !== '')) {
        await new Promise((r) => setTimeout(r, 250));
        child.stdin.write(`${line}\n`);
      }
    })();
  });
  const ja = makeTranslator('ja');
  const options = { allowRemove: true, footer: ja('main.rpcSavedRemoveHint'), invalidMessage: ja('main.rpcSavedInputInvalid') };
  const hint = '(削除したい選択肢があれば、-1,2のように削除したい選択肢の番号にマイナスをつけて、カンマでつないで入力してください。)';
  eq(ja('main.rpcSavedRemoveHint'), hint, 'ja hint is the exact sentence');
  eq(makeTranslator('en')('main.rpcSavedRemoveHint').includes('-1,2'), true, 'en hint has the example');
  eq(makeTranslator('zh')('main.rpcSavedRemoveHint').includes('-1,2'), true, 'zh hint has the example');
  const plain = await run('2\n', 3, options);
  eq(plain.result, 1, 'real prompts: plain number returns the index');
  ok(plain.out.includes(`  3) item3\n${hint}\n`), 'real prompts: hint printed right after the list');
  const del = await run('-1,2\n', 3, options);
  eq(del.result, { pick: 1, remove: [0] }, 'real prompts: -1,2');
  const retry = await run('9\n-1,-1\n1,2\n-2\n', 3, options);
  eq(retry.result, { pick: null, remove: [1] }, 'real prompts: invalid inputs re-asked until valid');
  eq(retry.out.split(ja('main.rpcSavedInputInvalid')).length - 1, 3, 'real prompts: one short message per invalid input');
  const empty = await run('\n', 3, { ...options, defaultIndex: 0 });
  eq(empty.result, 0, 'real prompts: empty input keeps the default');
  const old = await run('-1\n2\n', 3, {});
  eq(old.result, 1, 'real prompts: without allowRemove a minus input is ignored as before');
  ok(!old.out.includes('削除'), 'real prompts: no hint without allowRemove');
}

// ---------------------------------------------------------------
// 7. 非対話（--rpc・--non-interactive・プリセット）は今までどおり問わない
// ---------------------------------------------------------------
{
  const h = harness('ja', []);
  const cfg = { ...freshCfg('flag', [INFURA_URL]), rpcUrls: [CUSTOM_URL], flags: { rpc: [CUSTOM_URL] } };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq([chain, h.log.menus.length, h.log.connects], [{ urls: [CUSTOM_URL] }, 0, [[CUSTOM_URL]]], '--rpc connects without menus');
  eq(existsSync(cfg.savedConfigPath), false, '--rpc is not saved');
}
{
  const h = harness('ja', []);
  const cfg = { ...freshCfg('ni', [INFURA_URL]), nonInteractive: true };
  const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq([chain, h.log.menus.length, h.log.connects], [{ urls: [PUBLIC_URL] }, 0, [[PUBLIC_URL]]], 'non-interactive uses presets, not saved nodes');
  eq(existsSync(cfg.savedConfigPath), false, 'non-interactive does not save');
}

// ---------------------------------------------------------------
// 8. ファイルの権限: 新規作成も書き換えも 0600・言語の保存でも保存したノードを保つ
// ---------------------------------------------------------------
{
  const path = fileOf('perm');
  writeFileSync(path, JSON.stringify({ lang: 'en', customRpcs: [CUSTOM_URL] }));
  if (POSIX) chmodSync(path, 0o644);
  realConfig.saveConfig({ lang: 'ja' }, path);
  eq(JSON.parse(readFileSync(path, 'utf8')), { lang: 'ja', customRpcs: [CUSTOM_URL] }, 'lang save keeps saved nodes');
  if (POSIX) eq(modeOf(path), 0o600, 'rewrite tightens 0644 to 0600');
  const created = fileOf('perm-new');
  realConfig.saveConfig({ customRpcs: [ALCHEMY_URL] }, created);
  if (POSIX) eq(modeOf(created), 0o600, 'new file is 0600');
  // 保存したファイルを読み直すと選択肢に出る（loadConfig の既存の読み方）
  const cfg = freshCfg('reload', JSON.parse(readFileSync(created, 'utf8')).customRpcs);
  const h = harness('ja', [0]);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.connects, [[ALCHEMY_URL]], 'saved file feeds the first option');
}

// ---------------------------------------------------------------
// 8b. 反証の所見の直し: 保存の失敗で止めない・壊れた JSON の文に鍵の断片を出さない・読めない古い項目を出さない
// ---------------------------------------------------------------
if (POSIX && process.getuid?.() !== 0) {
  const dir = join(temp, 'readonly'); (await import('node:fs')).mkdirSync(dir); chmodSync(dir, 0o555);
  const h = harness('ja', [1, ALCHEMY_KEY]);
  const cfg = { ...freshCfg('ro'), savedConfigPath: join(dir, 'verifier-config.json') };
  try {
    const chain = await real.setupChain(cfg, h.ui, h.prompts, h.connect);
    eq(chain, { urls: [ALCHEMY_URL] }, 'save failure does not stop the connected run');
    eq(cfg.customRpcs, [], 'cfg not changed when the save failed');
    eq(h.log.lines.length, 1, 'one warning line for the failed save');
    ok(h.log.lines[0].includes('EACCES') && !h.log.lines[0].includes(ALCHEMY_KEY), 'warning is the OS error without the key');
  } finally { chmodSync(dir, 0o755); }
} else { ok(true, 'read-only directory case skipped'); }
{
  const path = fileOf('broken');
  writeFileSync(path, `{"customRpcs": ["${ALCHEMY_URL}",,]}`);
  let message = '';
  try { realConfig.saveConfig({ lang: 'ja' }, path); } catch (e) { message = e.message; }
  eq(message, `config read failed: ${path}: invalid JSON`, 'broken JSON message is the path only');
  for (let i = 0; i + 4 <= ALCHEMY_KEY.length; i++) ok(!message.includes(ALCHEMY_KEY.slice(i, i + 4)) || path.includes(ALCHEMY_KEY.slice(i, i + 4)), `no key fragment ${i}`);
}
{
  const h = harness('ja', [1, ALCHEMY_KEY]);
  const cfg = freshCfg('junk', ['e', '1', 'not a url', 'file:///etc/passwd']);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq(h.log.menus[0].length, 4, 'only unreadable old entries: four options');
  eq(h.log.connects, [[ALCHEMY_URL]], 'second option is Alchemy without a saved option');
}
{
  const h = harness('ja', [0]);
  const cfg = freshCfg('junk-one', ['e', INFURA_URL]);
  await real.setupChain(cfg, h.ui, h.prompts, h.connect);
  eq([h.log.menus.length, h.log.connects], [1, [[INFURA_URL]]], 'one readable saved node among junk connects directly');
}

// ---------------------------------------------------------------
// 9. 変異: 試験が直しの要所を捕まえることを確かめる
// ---------------------------------------------------------------
async function survives(label, file, replacements, probe) {
  const mod = await load(file, replacements);
  let caught = false;
  try { await probe(mod); } catch { caught = true; }
  ok(caught, `mutant (${label}) is detected`);
}
const probeFirstOption = async (m) => {
  const h = harness('ja', [0]);
  await m.setupChain(freshCfg(`mut-first-${Math.random()}`, [INFURA_URL]), h.ui, h.prompts, h.connect);
  assert.deepEqual(h.log.connects, [[INFURA_URL]]);
  assert.equal(h.log.menus[0][0], TEXT.ja.option);
};
const probeFailNotSaved = async (m) => {
  const h = harness('ja', [3, CUSTOM_URL, 0, 0], { connectOk: (urls) => urls[0] === PUBLIC_URL });
  const cfg = freshCfg(`mut-fail-${Math.random()}`);
  await m.setupChain(cfg, h.ui, h.prompts, h.connect);
  assert.equal(existsSync(cfg.savedConfigPath), false);
};
const probeKeySaved = async (m) => {
  const h = harness('ja', [1, ALCHEMY_KEY]);
  const cfg = freshCfg(`mut-key-${Math.random()}`);
  await m.setupChain(cfg, h.ui, h.prompts, h.connect);
  assert.deepEqual(savedIn(cfg.savedConfigPath), [ALCHEMY_URL]);
};
const probeMany = async (m) => {
  const h = harness('ja', [0, 2]);
  await m.setupChain(freshCfg(`mut-many-${Math.random()}`, [ALCHEMY_URL, INFURA_URL, CUSTOM_URL]), h.ui, h.prompts, h.connect);
  assert.deepEqual(h.log.connects, [[CUSTOM_URL]]);
  assert.deepEqual(h.log.menus[1], [TEXT.ja.alchemy, TEXT.ja.infura, TEXT.ja.custom]);
};
await survives('no saved option', '../src/index.js', [['const offset = saved.length > 0 ? 1 : 0;', 'const offset = 0;']], probeFirstOption);
await survives('save before connect', '../src/index.js', [['const chain = await connect(cfg, ui, [url]);\n    if (chain) {', 'if (kind) rememberRpc(cfg, ui, url, kind);\n    const chain = await connect(cfg, ui, [url]);\n    if (chain) {']], probeFailNotSaved);
await survives('keys not saved', '../src/index.js', [["kind = idx === 1 ? 'Alchemy' : 'Infura';", '']], probeKeySaved);
await survives('always first saved node', '../src/index.js', [['const chain = await connect(cfg, ui, [saved[pick]]);', 'const chain = await connect(cfg, ui, [saved[0]]);']], probeMany);
await survives('saved junk shown', '../src/index.js', [['.filter((u) => displayRpcUrl(u) !== INVALID_RPC_URL)', '']], async (m) => {
  const h = harness('ja', [0]);
  await m.setupChain(freshCfg(`mut-junk-${Math.random()}`, ['e', INFURA_URL]), h.ui, h.prompts, h.connect);
  assert.deepEqual([h.log.menus.length, h.log.connects], [1, [[INFURA_URL]]]);
});
await survives('broken JSON quoted', '../src/config.js', [["e instanceof SyntaxError ? 'invalid JSON' : e.message", 'e.message']], async (m) => {
  const path = fileOf(`mut-broken-${Math.random()}`);
  writeFileSync(path, '{,,}');
  let message = '';
  try { m.saveConfig({ lang: 'ja' }, path); } catch (e) { message = e.message; }
  assert.equal(message, `config read failed: ${path}: invalid JSON`);
});
if (POSIX && process.getuid?.() !== 0) {
  await survives('save failure aborts', '../src/index.js', [['  } catch (e) {\n    ui.warn(redactRpcText(String(e?.message ?? e), [...configRpcUrls(cfg), url]));\n    return;\n  }', '  } finally { /* no catch */ }']], async (m) => {
    const dir = join(temp, `mut-ro-${Math.random()}`); (await import('node:fs')).mkdirSync(dir); chmodSync(dir, 0o555);
    const h = harness('ja', [1, ALCHEMY_KEY]);
    try { await m.setupChain({ ...freshCfg('mut-ro'), savedConfigPath: join(dir, 'c.json') }, h.ui, h.prompts, h.connect); }
    finally { chmodSync(dir, 0o755); }
  });
} else { ok(true, 'save failure mutant skipped'); }
await survives('full key in label', '../src/index.js', [['tail: key.slice(-4)', 'tail: key']], probeMany);
{
  const mod = await load('../src/config.js', [["{ encoding: 'utf8', mode: 0o600 }", "'utf8'"], ['try { fs.chmodSync(target, 0o600); } catch', 'try { /* no chmod */ } catch']]);
  const path = fileOf('mut-perm');
  writeFileSync(path, '{}'); if (POSIX) chmodSync(path, 0o644);
  mod.saveConfig({ customRpcs: [ALCHEMY_URL] }, path);
  if (POSIX) ok(modeOf(path) !== 0o600, 'mutant (no 0600) is detected');
  else ok(true, 'mutant (no 0600) skipped on win32');
}

// 便 RPCDEL の変異: 削除しない・別の項目を消す・採用を無視する・同じ番号の削除と採用を通す
const probeDelete = async (m) => {
  const h = harness('ja', [0, { pick: 1, remove: [0] }]);
  const path = writeSaved(`mut-del-${Math.random()}`);
  const cfg = { ...freshCfg('mut-del', SAVED3), savedConfigPath: path };
  const chain = await m.setupChain(cfg, h.ui, h.prompts, h.connect);
  assert.deepEqual(chain, { urls: [INFURA_URL] });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).customRpcs, [INFURA_URL, CUSTOM_URL]);
};
await survives('removal not saved', '../src/index.js', [['saveConfig({ customRpcs: kept }, cfg.savedConfigPath);', '/* not saved */']], probeDelete);
await survives('wrong item removed', '../src/index.js', [['indices.map((i) => saved[i])', 'indices.map((i) => saved[i + 1])']], probeDelete);
await survives('adoption ignored', '../src/index.js', [['connect(cfg, ui, [saved[answer.pick]])', 'connect(cfg, ui, [saved[0]])']], probeDelete);
for (const [label, before, after] of [
  ['adopt = delete accepted', 'if (pick !== null && remove.has(pick)) return null;', ''],
  ['out of range accepted', 'if (index >= count) return null;', ''],
  ['two adoptions accepted', 'if (pick !== null) return null;', ''],
]) {
  const mod = await load('../src/prompts.js', [[before, after]]);
  let caught = false;
  try {
    assert.equal(mod.parseSelectionWithRemoval('-1,1', 3), null);
    assert.equal(mod.parseSelectionWithRemoval('4', 3), null);
    assert.equal(mod.parseSelectionWithRemoval('1,2', 3), null);
  } catch { caught = true; }
  ok(caught, `mutant (${label}) is detected`);
}

rmSync(temp, { recursive: true, force: true });
console.log(`rpcsave-saved-node-unit: PASS (${assertions} assertions; 15 mutants killed)`);
