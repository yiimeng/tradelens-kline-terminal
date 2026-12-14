/* 区间取数（回测的时间维度）单测：分页、去重、区间裁剪、上限、取消。
 *
 * 用假 provider 模拟三家的 klines(symbol, tf, limit, endTime) 游标语义，
 * 覆盖 Binance（endTime 要毫秒）与 OKX（要秒）两种口径。
 *
 * 跑法：node test/unit-fetchrange.mjs
 */
import { fetchRange, estimateBars, INTERVAL_SEC } from '../src/js/feed.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const T0 = 1700000000;
const STEP = 60; // 1 分钟

const mkAll = (n) => Array.from({ length: n }, (_, i) => ({
  t: T0 + i * STEP, o: 100, h: 101, l: 99, c: 100 + (i % 7), v: 10,
}));

/** 假 provider：按 endTime 游标返回「不晚于该时刻」的最后 limit 根 */
function mkProvider(all, { pageLimit = 1000, calls = null } = {}) {
  return {
    klines: async (symbol, tf, limit, endTime) => {
      const endSec = endTime > 1e12 ? Math.floor(endTime / 1000) : endTime;
      if (calls) calls.push({ symbol, tf, limit, endTime, endSec });
      const upto = all.filter((b) => b.t <= endSec);
      return upto.slice(Math.max(0, upto.length - Math.min(limit, pageLimit)));
    },
  };
}

const run = async (all, from, to, opts = {}, providerOpts = {}) => {
  const p = mkProvider(all, providerOpts);
  const bars = await fetchRange(p, opts.providerId || 'binance', 'BTCUSDT', '1m', from, to, opts);
  return bars;
};

const tests = [];
const add = (name, fn) => tests.push({ name, fn });

/* ---------------------------------------------------------------- 用例 */

add('区间取数/跨多页也能拉全，且按时间升序', async () => {
  const all = mkAll(5000);
  const from = T0 + 1000 * STEP;
  const to = T0 + 4999 * STEP;
  const bars = await run(all, from, to, { providerId: 'binance' });
  const sorted = bars.every((b, i) => i === 0 || b.t > bars[i - 1].t);
  return {
    pass: bars.length === 4000 && sorted && bars[0].t === from && bars[bars.length - 1].t === to,
    info: `${bars.length} 根（期望 4000），${sorted ? '升序' : '乱序'}`,
  };
});

add('区间取数/不返回区间外的数据', async () => {
  const all = mkAll(3000);
  const from = T0 + 500 * STEP;
  const to = T0 + 800 * STEP;
  const bars = await run(all, from, to, {});
  const inside = bars.every((b) => b.t >= from && b.t <= to);
  return { pass: inside && bars.length === 301, info: `${bars.length} 根，全部在区间内=${inside}` };
});

add('区间取数/没有重复的时间戳', async () => {
  const all = mkAll(4000);
  const bars = await run(all, T0, T0 + 3999 * STEP, {});
  const set = new Set(bars.map((b) => b.t));
  return { pass: set.size === bars.length, info: `${bars.length} 根 / 去重后 ${set.size}` };
});

add('区间取数/maxBars 上限生效，且保留最近的部分', async () => {
  const all = mkAll(5000);
  const bars = await run(all, T0, T0 + 4999 * STEP, { maxBars: 1200 });
  const lastIsNewest = bars[bars.length - 1].t === T0 + 4999 * STEP;
  return {
    pass: bars.length <= 1200 + INIT && lastIsNewest,
    info: `${bars.length} 根（上限 1200），最后一根=${lastIsNewest}`,
  };
});

add('区间取数/shouldStop 能中途取消', async () => {
  const all = mkAll(5000);
  let n = 0;
  const bars = await run(all, T0, T0 + 4999 * STEP, {
    shouldStop: () => { n += 1; return n > 2; },
  });
  return { pass: bars.length > 0 && bars.length < 4000, info: `${bars.length} 根后取消` };
});

add('区间取数/Binance 传毫秒、Gate 传秒', async () => {
  const all = mkAll(2000);
  const bCalls = [];
  const gCalls = [];
  await run(all, T0, T0 + 1999 * STEP, { providerId: 'binance' }, { calls: bCalls });
  await run(all, T0, T0 + 1999 * STEP, { providerId: 'gate' }, { calls: gCalls, pageLimit: 1000 });
  const bMs = bCalls.every((c) => c.endTime > 1e12);
  const gSec = gCalls.every((c) => c.endTime < 1e12);
  return {
    pass: bMs && gSec && bCalls.length >= 2 && gCalls.length >= 2,
    info: `binance ${bCalls.length} 次(ms=${bMs}) / gate ${gCalls.length} 次(sec=${gSec})`,
  };
});

add('区间取数/支持 startTime 时分段并发，结果仍完整', async () => {
  const all = mkAll(50000);
  const calls = [];
  const p = mkProvider(all, { calls });
  p.supportsStartTime = true;
  const from = T0;
  const to = T0 + 49999 * STEP;
  const bars = await fetchRange(p, 'binance', 'BTCUSDT', '1m', from, to, {});
  const sorted = bars.every((b, i) => i === 0 || b.t > bars[i - 1].t);
  const uniq = new Set(bars.map((b) => b.t)).size === bars.length;
  return {
    pass: bars.length === 50000 && sorted && uniq,
    info: `${bars.length} 根（期望 50000），请求 ${calls.length} 次，无重复=${uniq}`,
  };
});

add('区间取数/结束早于开始时直接报错', async () => {
  let err = '';
  try {
    await run(mkAll(100), T0 + 1000, T0 + 500, {});
  } catch (e) { err = e.message; }
  return { pass: /结束时间/.test(err), info: err || '没有报错' };
});

add('区间取数/provider 返回空就停，不空转', async () => {
  const empty = { klines: async () => [] };
  const bars = await fetchRange(empty, 'binance', 'BTCUSDT', '1m', T0, T0 + 86400, {});
  return { pass: bars.length === 0, info: `${bars.length} 根` };
});

add('区间估算/一年 1 分钟约 52.5 万根', () => {
  const n = estimateBars('1m', T0, T0 + 365 * 86400);
  const ok = Math.abs(n - 525600) <= 1;
  const h = estimateBars('1h', T0, T0 + 365 * 86400);
  return { pass: ok && h === 8760, info: `1m ${n} 根 / 1h ${h} 根` };
});

add('区间估算/1 天以下也给得出数', () => {
  const n = estimateBars('1m', T0, T0 + 3600);
  return { pass: n === 60, info: `1 小时 = ${n} 根 1m` };
});

add('区间估算/周期表覆盖了常用周期', () => {
  const need = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];
  const miss = need.filter((k) => !INTERVAL_SEC[k]);
  return { pass: miss.length === 0, info: miss.length ? `缺 ${miss.join(',')}` : '齐全' };
});

/* ---------------------------------------------------------------- 运行 */

const INIT = 1; // maxBars 那一项的容差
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
