/* 美股盘前/盘后价解析单测（不联网）。
 *
 * 报文取自新浪 `hq.sinajs.cn/list=gb_aapl` 的真实响应（2026-11-03 收盘后抓的）。
 * 关键字段：1 常规价 / 21 延长时段价 / 22 涨跌幅 / 23 涨跌额 / 24 延长时段的时间。
 *
 * 跑法：node test/unit-uspre.mjs
 */
import {
  isUsSymbol, sinaUsCode, parseClockAmPm, parseSinaUsQuote, loadUsExtended,
} from '../src/js/uspre.js';

const R = [];
const test = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const REAL = `var hq_str_gb_aapl="苹果,331.9000,-1.90,2026-11-04 09:14:47,-6.4200,325.5800,334.5000,325.3300,351.7300,242.8900,63160026,45152763,4849655801006,8.30,39.990000,0.00,0.00,0.00,0.00,14611798135,63,329.8000,-0.63,-2.10,Nov 03 07:59PM EST,Nov 03 04:00PM EST,338.3200,6583684,1,2026,20877806463.0000,334.0266,306.9644,2184476187.4186,331.7000,338.3200";`;

const tests = [];
const add = (n, f) => tests.push({ name: n, fn: f });

add('真实报文 → 盘后价 329.80（相对常规收盘 331.90 跌 0.63%）', () => {
  const q = parseSinaUsQuote(REAL);
  return {
    pass: q && q.session === '盘后' && q.price === 329.8 && q.pct === -0.63 && q.chg === -2.1 && q.regular === 331.9,
    info: q ? `盘后 ${q.price} / ${q.pct}% / 常规 ${q.regular} / ${q.at}` : 'null',
  };
});

add('延长时段时间是上午 → 判成盘前', () => {
  const q = parseSinaUsQuote(REAL.replace('Nov 03 07:59PM EST', 'Nov 04 08:05AM EST'));
  return { pass: q && q.session === '盘前', info: q ? `${q.session} ${q.price}` : 'null' };
});

add('盘中（11:20AM）不显示 —— 那是常规时段，轴上已有最新价', () => {
  const q = parseSinaUsQuote(REAL.replace('Nov 03 07:59PM EST', 'Nov 03 11:20AM EST'));
  return { pass: q === null, info: String(q) };
});

add('延长时段价缺失（0.00）→ 返回 null，不画空标签', () => {
  const q = parseSinaUsQuote(REAL.replace('329.8000,-0.63,-2.10', '0.00,0.00,0.00'));
  return { pass: q === null, info: String(q) };
});

add('报文残缺 / 不是 hq 格式 → null（不能让整张图报错）', () => {
  const a = parseSinaUsQuote('HTTP 403 Forbidden');
  const b = parseSinaUsQuote('var hq_str_gb_aapl="苹果,1,2";');
  const c = parseSinaUsQuote('');
  return { pass: a === null && b === null && c === null, info: `${a}/${b}/${c}` };
});

add('AAPL.US → gb_aapl；只有 .US 后缀才算美股', () => {
  const code = sinaUsCode('AAPL.US');
  const ok = isUsSymbol('AAPL.US') && !isUsSymbol('600519.SH') && !isUsSymbol('BTCUSDT');
  return { pass: code === 'gb_aapl' && ok, info: `${code} / ${ok}` };
});

add('时钟解析：07:59PM=19.98，12:30AM=0.5，12:05PM=12.08', () => {
  const a = parseClockAmPm('Nov 03 07:59PM EST');
  const b = parseClockAmPm('Nov 04 12:30AM EST');
  const c = parseClockAmPm('Nov 04 12:05PM EST');
  const near = (x, y) => Math.abs(x - y) < 0.02;
  return { pass: near(a, 19.98) && near(b, 0.5) && near(c, 12.08), info: `${a.toFixed(2)} / ${b.toFixed(2)} / ${c.toFixed(2)}` };
});

/* ----------------------------------------------------------- 取数路径 */

globalThis.window = { native: { apiGet: async () => ({ ok: true, status: 200, body: REAL }) } };

add('loadUsExtended：走 hq.sinajs.cn，非美股不发请求', async () => {
  let hits = 0;
  const orig = globalThis.window.native.apiGet;
  globalThis.window.native.apiGet = async (u) => { hits += 1; return orig(u); };
  const q = await loadUsExtended('AAPL.US');
  const skip = await loadUsExtended('600519.SH');
  return {
    pass: q && q.price === 329.8 && skip === null && hits === 1,
    info: `请求 ${hits} 次 · ${q && q.session} ${q && q.price}`,
  };
});

add('loadUsExtended：接口 403（缺 Referer）→ 返回 null 而不是抛错', async () => {
  const orig = globalThis.window.native.apiGet;
  globalThis.window.native.apiGet = async () => ({ ok: false, status: 403, body: 'Forbidden' });
  const q = await loadUsExtended('AAPL.US');
  globalThis.window.native.apiGet = orig;
  return { pass: q === null, info: String(q) };
});

/* ----------------------------------------------------------- 运行 */
for (const t of tests) {
  try {
    const r = await t.fn();
    R.push({ name: t.name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name: t.name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
}

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
