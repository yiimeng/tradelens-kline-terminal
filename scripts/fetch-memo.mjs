/* 抓取 TheMarketMemo 资产表 → src/data/market-memo.json 快照
 *
 * 用法：node scripts/fetch-memo.mjs
 * 数据源是公开 Google Sheet，走 gviz CSV 端点，无需鉴权。
 * 快照随应用打包，离线也能看；页面里的「刷新」按钮会实时拉最新。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEMO, gvizUrl, parseSheet, buildModel, analyze } from '../src/js/memo.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.join(root, 'src', 'data', 'market-memo.json');

const sheets = {};
for (const name of MEMO.sheets) {
  const url = gvizUrl(name);
  const res = await fetch(url, { headers: { 'User-Agent': 'TradeLens/1.0' } });
  if (!res.ok) {
    console.error(`[fail] ${name}: HTTP ${res.status}`);
    process.exitCode = 1;
    continue;
  }
  const csv = await res.text();
  sheets[name] = { csv };
  const parsed = parseSheet(name, csv);
  console.log(`[ok] ${name}: ${parsed.items.length} 只 / ${parsed.sections.length} 大类 / 更新 ${parsed.updated}`);
}

const model = buildModel({
  Assets: sheets.Assets && parseSheet('Assets', sheets.Assets.csv),
  Structure: sheets.Structure && parseSheet('Structure', sheets.Structure.csv),
  Industry: sheets.Industry && parseSheet('Industry', sheets.Industry.csv),
});
const result = analyze(model);

const snap = {
  source: MEMO.docUrl,
  credit: MEMO.credit,
  updated: model.updated,
  fetchedAt: new Date().toISOString(),
  sheets,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(snap)}\n`, 'utf8');

console.log(`\n快照写入 ${path.relative(root, outFile)}  (${(fs.statSync(outFile).size / 1024).toFixed(1)} KB)`);
console.log(`合计 ${result.items.length} 只，更新 ${result.updated}，风险偏好 ${result.risk.score.toFixed(0)} (${result.risk.mood})`);
console.log('前 5 流入预测：');
for (const x of result.inflow.slice(0, 5)) {
  console.log(`  ${x.ticker.padEnd(6)} ${String(x.group || x.section).padEnd(22)} 预测 ${x.forecastScore.toFixed(0)} 流速 ${x.velPct.toFixed(0)} 加速 ${x.accPct.toFixed(0)}`);
}
