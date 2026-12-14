/* 美股日线缺失最新一根的回归测试。
 *
 * 根因：emDailyFull 用固定 24h TTL 缓存全量日线，美股收盘后（北京次日 05:00）
 * 新收盘价不会进缓存；klcache 只是把这个旧序列 merge 回去，图上就少一根。
 * 修法：全量缓存保留，末尾每 5 分钟用 1 次轻量请求（lmt=8）补新根。
 *
 * 跑法：node test/unit-em-daily-tail.mjs
 */
import { PROVIDERS } from '../src/js/feed.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};
const atest = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const OLD = [
  '2026-11-20,638.84,608.45,643.28,606.229,134753507,0',
  '2026-11-23,655.98,651.03,657.53,641.95,85330834,0',
  '2026-11-24,640.04,638.10,648.00,631.15,57682101,0',
];
const NEW = ['2026-11-25,617.10,633.93,634.89,607.74,81890585,0'];

const tailCalls = [];
let hasNew = false;
let fullPages = 0;

globalThis.window = {
  native: {
    apiGet: async (url) => {
      if (url.includes('searchapi.eastmoney.com')) {
        return { ok: true, status: 200, body: JSON.stringify({ QuotationCodeTable: { Data: [] } }) };
      }
      if (url.includes('lmt=1')) {
        // Eastmoney.resolve 探测 secid（105 / 106 / 107）
        return { ok: true, status: 200, body: JSON.stringify({ data: { klines: [OLD[2]] } }) };
      }
      if (url.includes('lmt=8')) {
        tailCalls.push(Date.now());
        return { ok: true, status: 200, body: JSON.stringify({ data: { klines: hasNew ? NEW : [OLD[2]] } }) };
      }
      if (url.includes('lmt=2000')) {
        fullPages += 1;
        const rows = fullPages % 2 === 1 ? OLD : [];  // 第二页空 → 结束分页
        return { ok: true, status: 200, body: JSON.stringify({ data: { klines: rows } }) };
      }
      throw new Error('unexpected ' + url);
    },
  },
};

const realNow = Date.now;
const day = (b) => (b ? new Date(b.t * 1000).toISOString().slice(0, 10) : '-');

await atest('首取：全量日线解析正常，末根是上一交易日', async () => {
  const bars = await PROVIDERS.eastmoney.klines('QQQ.US', '1d', 10);
  return {
    pass: bars.length === 3 && day(bars[bars.length - 1]) === '2026-11-23'
      && bars[bars.length - 1].c === 638.1,
    info: `${bars.length} 根，末根 ${day(bars[bars.length - 1])}`,
  };
});

await atest('收盘后 1 小时：轻量补末尾，新增一根且不重拉全量', async () => {
  const fullBefore = fullPages;
  hasNew = true;
  Date.now = () => realNow() + 3600 * 1000;
  const bars = await PROVIDERS.eastmoney.klines('QQQ.US', '1d', 10);
  const pagesAfter = fullPages - fullBefore;
  return {
    pass: tailCalls.length === 1 && pagesAfter === 0
      && bars.length === 4 && day(bars[bars.length - 1]) === '2026-11-24'
      && bars[bars.length - 1].c === 633.93,
    info: `末根 ${day(bars[bars.length - 1])}，尾刷 ${tailCalls.length} 次，全量新增 ${pagesAfter} 页`,
  };
});

await atest('5 分钟内再取：不再打接口（避免限流）', async () => {
  const before = tailCalls.length;
  Date.now = () => realNow() + 3600 * 1000 + 60 * 1000;
  const bars = await PROVIDERS.eastmoney.klines('QQQ.US', '1d', 10);
  return {
    pass: tailCalls.length === before && bars.length === 4,
    info: `新增尾刷 ${tailCalls.length - before} 次`,
  };
});

Date.now = realNow;

for (const t of R) if (t.info && t.info.startsWith('EXCEPTION')) t.pass = false;
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
