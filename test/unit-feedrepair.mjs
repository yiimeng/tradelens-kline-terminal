/* K 线「补齐」自动修复单测（不需要 Electron / 不联网）。
 *
 * 复现的线上问题：切到某个周期时首屏拿到的是**不齐**的数据
 * （尾部落后，或者中间有洞），以前只有手动点「刷新」才会补齐。
 * 现在 `Feed.load` 会检测不齐并后台重试，成功就通过 onLate 推给图表。
 *
 * 覆盖：
 *   · seriesGaps 的判定（尾部落后 / 中间洞 / 正常）
 *   · 首屏数据齐全时不该白白发请求
 *   · 首屏不齐 + 上游连续失败 → 重试到成功，onLate 收到完整数据
 *
 * 跑法：node test/unit-feedrepair.mjs
 */
import { Feed, PROVIDERS, seriesGaps, INTERVAL_SEC } from '../src/js/feed.js';
import { _resetMem } from '../src/js/klcache.js';

const R = [];
const test = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ----------------------------------------------------------- 假环境 */

const disk = new Map();
globalThis.window = {
  native: {
    cacheRead: async (k) => (disk.has(k) ? { ok: true, rows: disk.get(k) } : { ok: false }),
    cacheWrite: async (k, rows) => { disk.set(k, rows); return { ok: true }; },
    cacheStats: async () => ({ ok: true, files: [], bytes: 0 }),
    cacheClear: async () => { disk.clear(); return { ok: true }; },
  },
};

const IV = '1m';
const STEP = INTERVAL_SEC[IV];
const NOW = Math.floor(Date.now() / 1000);
const T_LAST = Math.floor(NOW / STEP) * STEP;            // 当前这一根的起点
const bar = (t, c = 100) => ({ t, o: c, h: c + 1, l: c - 1, c, v: 1 });

/** 最近 n 根、连续、一直到现在 */
const tailBars = (n) => Array.from({ length: n }, (_, i) => bar(T_LAST - (n - 1 - i) * STEP));
/** 旧的一段（尾部落后 10 个周期），用来模拟「首屏拿到的是旧缓存」 */
const oldBars = (n) => Array.from({ length: n }, (_, i) => bar(T_LAST - (n + 10 - i) * STEP));

function patchKlines(fn) {
  const orig = PROVIDERS.binance.klines;
  PROVIDERS.binance.klines = fn;
  return () => { PROVIDERS.binance.klines = orig; };
}

/* ----------------------------------------------------------- 用例 */

const tests = [];
const add = (n, f) => tests.push({ name: n, fn: f });

add('seriesGaps：连续到现在的数据算「齐」', async () => {
  const g = seriesGaps(tailBars(300), IV, 300);
  return { pass: g.holes === 0 && !g.behind, info: `holes=${g.holes} behind=${g.behind}` };
});

add('seriesGaps：尾部落后 10 个周期算「不齐」', async () => {
  const g = seriesGaps(oldBars(300), IV, 300);
  return { pass: g.behind === true && g.holes === 0, info: `holes=${g.holes} behind=${g.behind}` };
});

add('seriesGaps：中间挖掉 50 根能被数出来', async () => {
  const b = tailBars(300).filter((x, i) => !(i >= 100 && i < 150));
  const g = seriesGaps(b, IV, 300);
  return { pass: g.holes === 50 && !g.behind, info: `holes=${g.holes} behind=${g.behind}` };
});

add('首屏已经齐了 → 不再发请求、不推 onLate', async () => {
  disk.clear();
  _resetMem();
  const fresh = tailBars(300);
  let calls = 0;
  const restore = patchKlines(async (sym, tf, limit) => {
    calls += 1;
    const got = fresh.slice(-limit);
    return got;
  });
  try {
    const late = [];
    const feed = new Feed({ symbol: 'BTCUSDT', interval: IV, provider: 'binance' });
    const bars = await feed.load(300, { onLate: (b) => late.push(b) });
    await new Promise((r) => setTimeout(r, 600));
    return {
      pass: bars.length === 300 && late.length === 0 && calls <= 2,
      info: `${bars.length} 根 / onLate ${late.length} 次 / 请求 ${calls} 次`,
    };
  } finally { restore(); }
});

add('首屏是旧缓存 + 上游前两次失败 → 重试补到完整并推给图表', async () => {
  disk.clear();
  _resetMem();
  // 首屏：磁盘里只有旧的一段（尾部落后 10 根）
  disk.set('binance:BTCUSDT:1m', oldBars(300).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));
  const fresh = tailBars(300);
  let calls = 0;
  const restore = patchKlines(async (sym, tf, limit) => {
    calls += 1;
    if (calls <= 2) throw new Error('模拟上游抖动');
    return fresh.slice(-limit);
  });
  try {
    const late = [];
    const feed = new Feed({ symbol: 'BTCUSDT', interval: IV, provider: 'binance' });
    const bars = await feed.load(300, { onLate: (b) => late.push(b) });
    const firstBehind = seriesGaps(bars, IV, 300).behind;   // 首屏只有旧缓存 → 落后
    for (let i = 0; i < 50 && !late.length; i += 1) await new Promise((r) => setTimeout(r, 200));
    const last = late.length ? late[late.length - 1] : [];
    const g = seriesGaps(last, IV, 300);
    return {
      pass: firstBehind && last.length >= 300 && g.holes === 0 && !g.behind && calls >= 3,
      info: `首屏 ${bars.length} 根(落后=${firstBehind}) → 修复 ${last.length} 根 / 请求 ${calls} 次 / holes=${g.holes} behind=${g.behind}`,
    };
  } finally { restore(); }
});

add('WS 跳空 → notifyDiscontinuity 会触发补数', async () => {
  disk.clear();
  _resetMem();
  const fresh = tailBars(300);
  let calls = 0;
  const restore = patchKlines(async (sym, tf, limit) => { calls += 1; return fresh.slice(-limit); });
  try {
    const late = [];
    const feed = new Feed({ symbol: 'BTCUSDT', interval: IV, provider: 'binance' });
    await feed.load(300, { onLate: (b) => late.push(b) });
    disk.set('binance:BTCUSDT:1m', fresh.slice(0, 100).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));
    const before = calls;
    feed.notifyDiscontinuity();
    for (let i = 0; i < 30 && !late.length; i += 1) await new Promise((r) => setTimeout(r, 200));
    return { pass: calls > before && late.length > 0, info: `补数请求 ${calls - before} 次 / onLate ${late.length} 次` };
  } finally { restore(); }
});

add('修复途中又 load（切周期 / 点刷新）→ 旧任务立刻收摊，不抛 TypeError', async () => {
  disk.clear();
  _resetMem();
  const rejections = [];
  const onRej = (e) => rejections.push(String(e && e.message));
  process.on('unhandledRejection', onRej);

  let calls = 0;
  // 三个阶段：first = 首屏旧数据；repair = 修复请求全失败（逼它继续循环）；
  // second = 用户切周期后那次 load 的真实响应
  let mode = 'first';
  const restore = patchKlines(async (sym, tf, limit) => {
    calls += 1;
    if (mode === 'first') { mode = 'repair'; return oldBars(300).slice(-limit); }
    if (mode === 'repair') throw new Error('模拟上游抖动');
    return tailBars(300).slice(-limit);
  });
  try {
    const late = [];
    const feed = new Feed({ symbol: 'REPAIRUSDT', interval: IV, provider: 'binance' });
    const first = await feed.load(300, { onLate: (b) => late.push(b) });
    const behind = seriesGaps(first, IV, 300).behind;
    await new Promise((r) => setTimeout(r, 200));              // 修复已在等待重试
    mode = 'second';
    await feed.load(300, { refresh: true });                   // 用户切周期/刷新：同一实例再来一次
    const callsAfterSecond = calls;
    const keptCb = typeof feed._onLate === 'function';
    await new Promise((r) => setTimeout(r, 2600));             // 覆盖旧的 900ms + 1800ms 两次重试窗口
    process.off('unhandledRejection', onRej);
    return {
      pass: behind && keptCb && late.length === 0 && calls === callsAfterSecond && rejections.length === 0,
      info: `首屏落后=${behind} / 回调保留=${keptCb} / onLate ${late.length} 次 / 旧任务多打 ${calls - callsAfterSecond} 次 / 未捕获异常 ${rejections.length} 次`,
    };
  } finally {
    restore();
    process.off('unhandledRejection', onRej);
  }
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
