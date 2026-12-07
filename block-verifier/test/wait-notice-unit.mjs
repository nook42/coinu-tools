// 便 VERIFWAIT（2026-12-07）: 時間のかかる段階の前に「何をしていて、待ってほしい」ことを1行出す。
// 表示だけの変更の試験。##CHECK / ##RESULT の行・採点・vendor は変えない。
// 外部通信なし（chain は差し替え・R2 は空の artifactDir）・.env を読まない。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t as makeTranslator, SUPPORTED_LANGS } from '../src/i18n.js';
import { makeUi, verifyOneBlock } from '../src/index.js';
import { loadConfig } from '../src/config.js';

let assertions = 0;
const eq = (a, b, label) => { assert.deepEqual(a, b, label); assertions++; };
const ok = (a, label) => { assert.ok(a, label); assertions++; };

// 待ちの行の鍵（新しい鍵を足したらここへ）。3言語の対応を確かめる。
const WAIT_KEYS = ['main.waitSystemAudit', 'main.waitMinute'];

eq([...SUPPORTED_LANGS].sort(), ['en', 'ja', 'zh'], 'three languages');
const catalogs = Object.fromEntries(SUPPORTED_LANGS.map((lang) => [lang, makeTranslator(lang)]));
for (const key of WAIT_KEYS) {
  const texts = {};
  for (const lang of SUPPORTED_LANGS) {
    const text = catalogs[lang](key);
    ok(typeof text === 'string' && text !== key, `${key} exists in ${lang}`);
    ok(!/\{[a-zA-Z]+\}/.test(text), `${key} (${lang}) has no unresolved placeholder`);
    ok(text.length > 0 && !text.includes('\n'), `${key} (${lang}) is one line`);
    texts[lang] = text;
  }
  ok(/[぀-ヿ]/.test(texts.ja), `${key} ja contains Japanese kana`);
  ok(/[一-鿿]/.test(texts.zh) && !/[぀-ヿ]/.test(texts.zh), `${key} zh is Chinese without kana`);
  ok(/[A-Za-z]{4,}/.test(texts.en) && !/[぀-ヿ一-鿿]/.test(texts.en), `${key} en is English only`);
  ok(texts.ja !== texts.en && texts.zh !== texts.en, `${key} is translated per language`);
}

// 動作: systemAudit を呼ぶ「前」に待ちの行が出ている。chain は systemAudit の呼び出しを記録するだけの差し替え。
const dir = mkdtempSync(join(tmpdir(), 'verif-wait-'));
try {
  for (const lang of SUPPORTED_LANGS) {
    const cfg = loadConfig(['--lang', lang, '--non-interactive', '--block', '1', '--artifact-dir', dir]);
    cfg.nonInteractive = true;
    cfg.artifactDir = dir;
    cfg.dataDir = join(dir, 'data');
    const out = [];
    const translate = makeTranslator(lang);
    const ui = {
      t: translate, redactText: (s) => s,
      println: (s = '') => out.push(String(s)),
      section: () => {},
      warn: (s = '') => out.push(`WARN ${s}`),
      askYesNo: async () => true, askChoice: async () => 0, askInput: async () => '',
      isInteractive: false,
    };
    const chain = {
      async systemAudit() { out.push('<<systemAudit called>>'); throw new Error('stub: no chain'); },
    };
    try { await verifyOneBlock(cfg, chain, ui, 1); } catch { /* 後続のステージの差し替え不足は本試験の対象外 */ }
    const wait = translate('main.waitSystemAudit');
    const waitAt = out.indexOf(wait);
    const calledAt = out.indexOf('<<systemAudit called>>');
    ok(waitAt >= 0, `[${lang}] wait line printed`);
    ok(calledAt >= 0, `[${lang}] systemAudit reached`);
    ok(waitAt < calledAt, `[${lang}] wait line is printed BEFORE systemAudit`);
    eq(out.filter((line) => line === wait).length, 1, `[${lang}] wait line printed exactly once`);
    ok(!out.some((line) => line.startsWith('##')), `[${lang}] verifyOneBlock itself prints no machine lines`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 機械可読の行（##CHECK / ##RESULT）の形は emitNonInteractiveOutcome だけが出す。待ちの行は ## で始まらない。
for (const key of WAIT_KEYS) {
  for (const lang of SUPPORTED_LANGS) ok(!catalogs[lang](key).startsWith('##'), `${key} (${lang}) is not a machine line`);
}
// 待ちの行は index.js の中で systemAudit の呼び出しより前にある（ソースの並び）。
const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
ok(source.indexOf("ui.t('main.waitSystemAudit')") > 0
  && source.indexOf("ui.t('main.waitSystemAudit')") < source.indexOf('await chain.systemAudit()'),
'source order: wait notice before chain.systemAudit()');

// Stage C: 実測で30秒以上黙った2段（採点・タイムライン照合）は、既存の「いま何をしているか」の行の直後に待ちの行を出す。
const resultsSource = readFileSync(new URL('../src/stages/results.js', import.meta.url), 'utf8');
for (const [name, count] of [['scoringGroups', 1], ['timelineChecking', 2]]) {
  const re = new RegExp(`ui\\.println\\(ui\\.t\\('stageC\\.${name}'[^\\n]*\\);\\n\\s*ui\\.println\\(ui\\.t\\('main\\.waitMinute'\\)\\);`, 'g');
  eq((resultsSource.match(re) || []).length, count, `Stage C ${name}: wait line follows the progress line (${count}x)`);
  eq(resultsSource.split(`ui.t('stageC.${name}'`).length - 1, count, `Stage C ${name}: no progress line without a wait line`);
}
eq(resultsSource.split("ui.t('main.waitMinute')").length - 1, 3, 'main.waitMinute is printed in exactly 3 places');

console.log(`PASS wait-notice-unit (${assertions} assertions)`);
