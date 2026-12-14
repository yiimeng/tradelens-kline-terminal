/* K 线缓存体检 / 清洗工具
 *
 * 跑法：
 *   node scripts/audit-kline-cache.mjs            # 只体检，不写任何文件
 *   node scripts/audit-kline-cache.mjs --clean    # 顺手把可判定的脏行清掉并落盘
 *
 * 体检四类问题（都真实出现过）：
 *   ① 结构：重复时间戳 / 时间非升序 / OHLC 非正 —— 复权口径换代留下的负价缓存
 *   ② 非交易时段：股票分钟线落在周末、午休、盘外 —— 上游把另一年的数据写成了今年的周六
 *   ③ 跨年同值复制：同一个「月日+时刻」在两年里 OHLCV 完全相同 —— ② 的成因特征
 *   ④ 单点离群：一根相对前一根跳 >80%、下一根又回到原处 —— 复权算错留下的针
 *
 * --clean 的两种处置：
 *   · 非正价（复权口径换代留下的）→ **删掉整个文件**，下次打开整窗重取。
 *     不能只删那几百根：剩下的价格一半是旧口径、一半是新口径，接起来是断层的，
 *     比没有数据更糟。App 的 hasInvalidPrice 本来也会把它当「没有缓存」。
 *   · 非交易时段的幽灵行 → 逐根剔除后回写（它们只是重复的脏行，删掉即还原）。
 *   ③④ 只报告，交给人判断。
 * 缓存目录与 App 一致：<userData>/kline-cache。macOS 默认在
 * ~/Library/Application Support/TradeLens/kline-cache，可用 TL_CACHE_DIR 覆盖。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isOffSessionBar } from '../src/js/feed.js';

const CLEAN = process.argv.includes('--clean');
const dir = process.env.TL_CACHE_DIR
  || path.join(process.env.HOME, 'Library/Application Support/TradeLens/kline-cache');

const STEP = {
  '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800,
  '1h': 3600, '2h': 7200, '4h': 14400, '6h': 21600,
  '1d': 86400, '1w': 604800, '1M': 2592000,
};

if (!fs.existsSync(dir)) {
  console.error(`找不到缓存目录：${dir}`);
  process.exit(1);
}

const rowsToBars = (rows) => rows.map((r) => ({
  t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +(r[5] || 0),
}));
const barsToRows = (bars) => bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]);

let scanned = 0;
let dirtyFiles = 0;
let cleanedFiles = 0;
let removedFiles = 0;
let droppedBars = 0;
const warnings = [];

for (const file of fs.readdirSync(dir)) {
  if (!file.endsWith('.json.gz')) continue;
  const full = path.join(dir, file);
  let payload;
  try { payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(full)).toString()); } catch { continue; }
  const rows = payload.rows || [];
  if (!rows.length) continue;
  scanned += 1;

  const base = file.replace(/\.json\.gz$/, '');
  const parts = base.split('_');
  const interval = parts[parts.length - 1];
  const symbol = parts.slice(1, -1).join('_');
  const step = STEP[interval] || 0;

  let bars = rowsToBars(rows).sort((a, b) => a.t - b.t);
  const before = bars.length;
  const issues = [];

  // ① 结构 + 负价
  const badPx = bars.filter((b) => !(b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0)).length;
  const seen = new Set();
  let dup = 0;
  bars = bars.filter((b) => {
    if (seen.has(b.t)) { dup += 1; return false; }
    seen.add(b.t);
    return true;
  });
  if (badPx) issues.push(`非正价 ${badPx}`);
  if (dup) issues.push(`重复时间戳 ${dup}`);

  // ①b 日线及以上只有 1~2 根 = 上游给的快照，不是历史（Yahoo 的部分中国指数、东财的美股 ETF）
  const snapshot = step >= 86400 && bars.length > 0 && bars.length < 3;
  if (snapshot) issues.push(`只有 ${bars.length} 根（上游快照，不是历史）`);

  // ② 非交易时段（只对股票分钟线）
  let off = 0;
  if (step && step < 86400 && /\.(SH|SZ|HK|US|IDX)$/.test(symbol)) {
    const keep = bars.filter((b) => !isOffSessionBar(symbol, interval, b.t));
    off = bars.length - keep.length;
    bars = keep;
    if (off) issues.push(`非交易时段 ${off}`);
  }

  // ③ 跨年同值复制（只报告）
  if (step && step <= 86400) {
    const sig = new Map();
    let clone = 0;
    for (const b of bars) {
      const d = new Date(b.t * 1000);
      const key = `${d.getUTCMonth() + 1}-${d.getUTCDate()} ${d.getUTCHours()}:${d.getUTCMinutes()} ${b.o}|${b.h}|${b.l}|${b.c}|${b.v}`;
      const y = d.getUTCFullYear();
      const prev = sig.get(key);
      if (prev !== undefined && prev !== y) clone += 1;
      else if (prev === undefined) sig.set(key, y);
    }
    if (clone) warnings.push(`${file} → 跨年同值复制 ${clone} 根（疑似年份错位）`);
  }

  // ④ 单点离群（只报告）
  let spike = 0;
  for (let i = 1; i < bars.length - 1; i += 1) {
    const p = bars[i - 1].c; const c = bars[i].c; const n = bars[i + 1].c;
    if (!(p > 0 && c > 0 && n > 0)) continue;
    if (Math.abs(c / p - 1) > 0.8 && Math.abs(n / p - 1) < 0.1) spike += 1;
  }
  if (spike) warnings.push(`${file} → 单点离群 ${spike} 根`);

  if (!issues.length) continue;
  dirtyFiles += 1;
  const action = (badPx || snapshot) ? '删文件（整窗重取）' : `剔除 ${before - bars.length} 根`;
  console.log(`${file}  (${before} 根) → ${issues.join(' · ')} · ${action}`);

  if (!CLEAN) { droppedBars += before - bars.length; continue; }
  if (badPx || snapshot) {
    fs.rmSync(full, { force: true });
    removedFiles += 1;
  } else {
    const out = { v: payload.v || 1, savedAt: Date.now(), rows: barsToRows(bars) };
    fs.writeFileSync(full, zlib.gzipSync(Buffer.from(JSON.stringify(out))));
    cleanedFiles += 1;
    droppedBars += before - bars.length;
  }
}

console.log(`\n扫描 ${scanned} 个文件 · 有问题 ${dirtyFiles} 个 · 剔除非交易时段 ${droppedBars} 根`);
if (warnings.length) {
  console.log('需要人工判断：');
  for (const w of warnings) console.log('  ' + w);
}
if (CLEAN) {
  console.log(`已清洗 ${cleanedFiles} 个文件、删除 ${removedFiles} 个负价缓存（下次打开会自动重取）`);
} else if (dirtyFiles) {
  console.log('加 --clean 可处理：负价缓存→删文件重取；幽灵行→剔除后回写');
}
