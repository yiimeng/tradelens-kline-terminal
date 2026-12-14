/* K 线缓存单测：内存 + 磁盘两层、增量补齐、去重、LRU、force。
 *
 * 用假 provider（记调用次数）+ 假 native（内存里模拟磁盘）跑，
 * 断言「第二次取同一段不该再发请求」这类行为。
 *
 * 跑法：node test/unit-klcache.mjs
 */
import {
  getBars, mergeBars, keyOf, _resetMem, clearCache, cacheInfo, hasInvalidPrice, readCachedBars,
  _tooShortHistory,
} from '../src/js/klcache.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ----------------------------------------------------------- 假环境 */

const disk = new Map();
globalThis.window = {
  native: {
    cacheRead: async (k) => (disk.has(k) ? { ok: true, rows: disk.get(k) } : { ok: false }),
    cacheWrite: async (k, rows) => { disk.set(k, rows); return { ok: true, bytes: rows.length }; },
    cacheStats: async () => ({ ok: true, files: [], bytes: 0 }),
    cacheClear: async () => { disk.clear(); return { ok: true, removed: 0 }; },
  },
};

const T0 = 1700000000;
const STEP = 60;
const ALL = Array.from({ length: 20000 }, (_, i) => ({
  t: T0 + i * STEP, o: 100, h: 101, l: 99, c: 100 + (i % 5), v: 1,
}));

function mkProvider() {
  const p = {
    calls: 0,
    klines: async (symbol, tf, limit, endTime) => {
      p.calls += 1;
      const endSec = endTime > 1e12 ? Math.floor(endTime / 1000) : endTime;
      const upto = ALL.filter((b) => b.t <= endSec);
      return upto.slice(Math.max(0, upto.length - limit));
    },
  };
  return p;
}

const base = (provider, from, to, extra = {}) => getBars({
  provider,
  providerId: 'binance',
  symbol: 'BTCUSDT',
  interval: '1m',
  from,
  to,
  ...extra,
});

/* ----------------------------------------------------------- 用例 */

const tests = [];
const add = (name, fn) => tests.push({ name, fn });

add('冷启动：第一次要发请求，数据完整', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  const to = T0 + 2000 * STEP;
  const bars = await base(p, from, to);
  const before = p.calls;
  const again = await base(p, from, to);
  return {
    pass: before >= 1 && p.calls === before
      && bars.length === 1001 && bars[0].t === from && bars[bars.length - 1].t === to
      && again.length === 1001,
    info: `首次 ${before} 次请求，再取 ${p.calls - before} 次，${bars.length} 根`,
  };
});

add('热启动：同一段再取一次，不再发请求', async () => {
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  const to = T0 + 2000 * STEP;
  await base(p, from, to);          // 第一次（内存已命中）
  const before = p.calls;
  const bars = await base(p, from, to);
  return {
    pass: p.calls === before && bars.length === 1001,
    info: `请求仍为 ${p.calls} 次（没有再发）· ${bars.length} 根`,
  };
});

add('增量：只补后面新增的那一段', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  await base(p, from, T0 + 2000 * STEP);
  const afterFirst = p.calls;
  const bars = await base(p, from, T0 + 2200 * STEP);
  return {
    pass: p.calls === afterFirst + 1 && bars[bars.length - 1].t === T0 + 2200 * STEP,
    info: `补了 ${p.calls - afterFirst} 次请求，拿到 ${bars.length} 根`,
  };
});

add('增量：往前扩区间只补头部', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  await base(p, T0 + 1000 * STEP, T0 + 2000 * STEP);
  const afterFirst = p.calls;
  const bars = await base(p, T0 + 500 * STEP, T0 + 2000 * STEP);
  return {
    pass: p.calls === afterFirst + 1 && bars[0].t === T0 + 500 * STEP && bars.length === 1501,
    info: `补了 ${p.calls - afterFirst} 次，${bars.length} 根`,
  };
});

add('去重：重叠区间不会出现重复时间戳', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  await base(p, T0 + 1000 * STEP, T0 + 1500 * STEP);
  const bars = await base(p, T0 + 1200 * STEP, T0 + 1800 * STEP);
  const uniq = new Set(bars.map((b) => b.t)).size;
  return { pass: uniq === bars.length, info: `${bars.length} 根 / 去重 ${uniq}` };
});

add('磁盘命中：清掉内存后不再发请求', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  const to = T0 + 1600 * STEP;
  await base(p, from, to);
  // 等落盘（writeDisk 是异步的，但 native 是同步写入 Map 的微任务）
  await new Promise((r) => setTimeout(r, 10));
  _resetMem();                       // 只清内存，磁盘还在
  const before = p.calls;
  const bars = await base(p, from, to);
  return {
    pass: p.calls === before && bars.length === 601,
    info: `磁盘命中：请求仍是 ${p.calls} 次，${bars.length} 根`,
  };
});

add('force：强制忽略缓存重新拉', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  const to = T0 + 1500 * STEP;
  await base(p, from, to);
  const before = p.calls;
  await base(p, from, to, { force: true });
  return { pass: p.calls > before, info: `force 后请求 ${p.calls - before} 次` };
});

add('limit 模式：不传 from/to 时返回最近 N 根', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const bars = await getBars({
    provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 300,
    to: T0 + 5000 * STEP,
  });
  return { pass: bars.length === 300, info: `${bars.length} 根` };
});

add('maxBars：返回条数受上限约束，且保留最近的', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const to = T0 + 10000 * STEP;
  const from = T0;
  const bars = await base(p, from, to, { maxBars: 500 });
  return {
    pass: bars.length <= 500 && bars[bars.length - 1].t === to,
    info: `${bars.length} 根（上限 500），最后一根对=${bars[bars.length - 1].t === to}`,
  };
});

add('并发：同 key 的旧慢请求不能覆盖后的刷新结果', async () => {
  disk.clear();
  _resetMem();
  const from = T0;
  const to = T0 + STEP;
  const p = {
    klines: async (symbol, tf, limit, endTime) => {
      const endSec = endTime > 1e12 ? Math.floor(endTime / 1000) : endTime;
      const isRefresh = endSec === to;
      if (isRefresh) await new Promise((r) => setTimeout(r, 20));
      else await new Promise((r) => setTimeout(r, 80));
      return [{ t: from, o: 1, h: 2, l: 1, c: isRefresh ? 2 : 1, v: 1 }];
    },
  };
  await Promise.all([base(p, from, to), base(p, from, to, { refresh: true })]);
  await new Promise((r) => setTimeout(r, 10));
  const cached = await readCachedBars({ provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m' });
  return { pass: cached.length === 1 && cached[0].c === 2, info: `最终收盘 ${cached[0] && cached[0].c}` };
});

add('合并：后写入的覆盖先写入的同时间戳', () => {
  const a = [{ t: 1, c: 10 }, { t: 2, c: 20 }];
  const b = [{ t: 2, c: 22 }, { t: 3, c: 30 }];
  const m = mergeBars(a, b);
  return { pass: m.length === 3 && m[1].c === 22, info: m.map((x) => x.c).join(',') };
});

add('缓存键包含数据源、品种与周期', () => {
  const a = keyOf('binance', 'BTCUSDT', '1m');
  const b = keyOf('gate', 'BTCUSDT', '1m');
  const c = keyOf('binance', 'ETHUSDT', '1m');
  return { pass: a !== b && a !== c && a === 'binance:BTCUSDT:1m', info: a };
});

add('清空缓存后需要重新拉', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 100 * STEP;
  const to = T0 + 400 * STEP;
  await base(p, from, to);
  const before = p.calls;
  await clearCache();
  await base(p, from, to);
  return { pass: p.calls > before, info: `清空后又发了 ${p.calls - before} 次` };
});

add('缓存信息能读到内存占用', async () => {
  const info = await cacheInfo();
  return { pass: info && info.mem && typeof info.mem.total === 'number', info: `内存 ${info.mem.total} 根 / ${info.mem.entries.length} 项` };
});

/* 这条是回归守卫：上游被墙时 TCP 会一直挂着不返回，以前 getBars 会跟着挂死，
 * 表现就是「明明有缓存，K 线却永远加载不出来」。现在补最新那段有 5 秒上限，
 * 超时就用缓存交差。 */
add('有缓存 + 网络永不返回 → 超时后用缓存，不能挂死', async () => {
  disk.clear();
  _resetMem();
  const key = keyOf('binance', 'BTCUSDT', '1m');
  const cached = ALL.slice(0, 500).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]);
  disk.set(key, cached);

  // 永不 resolve：模拟连接被墙挂住（不是报错，是没响应）
  const hang = { klines: () => new Promise(() => {}) };

  const t0 = Date.now();
  const bars = await getBars({
    provider: hang, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 1000,
  });
  const ms = Date.now() - t0;
  return {
    pass: bars.length === 500 && ms < 9000,
    info: `返回 ${bars.length} 根 / 等了 ${ms}ms`,
  };
});

/* 断网降级的真实场景：币安连不上自动切到 Gate，key 从 binance:* 变成 gate:*，
 * 而历史缓存全在 binance 名下 —— 不借过来的话，降级等于把本地历史也丢了。 */
add('当前源没缓存 + 另一个源有 → 借来用', async () => {
  disk.clear();
  _resetMem();
  disk.set(keyOf('binance', 'BTCUSDT', '1m'), ALL.slice(0, 500).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));

  const hang = { klines: () => new Promise(() => {}) };
  const t0 = Date.now();
  const bars = await getBars({
    provider: hang,
    providerId: 'gate',
    symbol: 'BTCUSDT',
    interval: '1m',
    limit: 1000,
    fallbackProviderIds: ['binance'],
  });
  return {
    // 借来的数据只等 BORROW_WAIT_MS（6s）就去问当前源，当前源挂住就用借的顶上，
    // 不能无限等（也不能短于「单域名超时 + 一次正常响应」，否则永远等不到当前源）
    pass: bars.length === 500 && Date.now() - t0 < 8000,
    info: `${bars.length} 根 / ${Date.now() - t0}ms`,
  };
});

/* 借来的旧缓存不能当「加载完成」：当前源一旦能取到数据，必须**整段替换**。
 * 以前这里直接跳过请求，别的源那份六天前的缓存就永久顶替了当前源 ——
 * 5m/30m 只显示一根最新 K 线、中间一大段空白就是这个症状。 */
add('借来的旧缓存 → 当前源取到数据后整段替换（不混源）', async () => {
  disk.clear();
  _resetMem();
  // binance 名下有一份「旧」缓存，覆盖窗口的前半段，收盘价用 700 标记
  const old = [];
  for (let i = 1500; i <= 1999; i += 1) {
    old.push([T0 + i * STEP, 700, 701, 699, 700, 1]);
  }
  disk.set(keyOf('binance', 'BTCUSDT', '1m'), old);
  // 当前源（gate）能取到整段窗口，收盘价用 900 标记
  const p = {
    calls: 0,
    klines: async (symbol, tf, limit, endTime) => {
      p.calls += 1;
      const endSec = endTime > 1e12 ? Math.floor(endTime / 1000) : endTime;
      return ALL.filter((b) => b.t <= endSec).slice(-limit)
        .map((b) => ({ ...b, o: 900, h: 901, l: 899, c: 900, v: 2 }));
    },
  };
  const bars = await getBars({
    provider: p, providerId: 'gate', symbol: 'BTCUSDT', interval: '1m',
    limit: 1000, to: T0 + 2000 * STEP, fallbackProviderIds: ['binance'],
  });
  await new Promise((r) => setTimeout(r, 10));
  const mixed = bars.some((b) => b.c === 700);
  const gateKey = disk.get(keyOf('gate', 'BTCUSDT', '1m')) || [];
  return {
    pass: bars.length === 1000 && !mixed && gateKey.length >= 1000,
    info: `${bars.length} 根 / 混源=${mixed} / 落到 gate 缓存 ${gateKey.length} 根`,
  };
});

/* 中间的空洞（以前某次分页失败留下的）必须能自愈：前后都不缺，只有中间断了一截 */
add('缓存中间有空洞 → 自动补上', async () => {
  disk.clear();
  _resetMem();
  const rows = ALL.slice(0, 1000)
    .filter((_, i) => !(i >= 400 && i < 600))       // 挖掉中间 200 根
    .map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]);
  disk.set(keyOf('binance', 'BTCUSDT', '1m'), rows);
  const p = mkProvider();
  const bars = await getBars({
    provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m',
    limit: 1000, to: T0 + 999 * STEP,
  });
  let holes = 0;
  for (let i = 1; i < bars.length; i += 1) if (bars[i].t - bars[i - 1].t !== STEP) holes += 1;
  return {
    pass: bars.length === 1000 && holes === 0 && p.calls >= 1,
    info: `${bars.length} 根 / 缺口 ${holes} / 请求 ${p.calls} 次`,
  };
});

/* 手动刷新：整段重取，但**不能把历史缓存截短**（以前 force 会只留窗口那一千根） */
add('refresh：重取当前窗口，历史缓存不缩水', async () => {
  disk.clear();
  _resetMem();
  const key = keyOf('binance', 'BTCUSDT', '1m');
  disk.set(key, ALL.slice(0, 2000).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));
  const p = mkProvider();
  const bars = await getBars({
    provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m',
    limit: 1000, to: T0 + 1999 * STEP, refresh: true,
  });
  await new Promise((r) => setTimeout(r, 10));
  const kept = (disk.get(key) || []).length;
  return {
    pass: p.calls >= 1 && bars.length === 1000 && kept === 2000,
    info: `请求 ${p.calls} 次 / 返回 ${bars.length} 根 / 缓存保留 ${kept} 根`,
  };
});

/* 镜像源（binance 主站 / data-api.binance.vision）是同一家交易所的同一套数据：
 * 声明 cacheId 相同就该命中同一份缓存，切节点不能重新下载。 */
add('镜像源共用缓存：cacheId 相同即命中同一份历史', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const from = T0 + 1000 * STEP;
  const to = T0 + 1500 * STEP;
  await base(p, from, to);                    // 先按 binance 存一份
  const before = p.calls;
  const mirror = { ...p, id: 'binancevision', cacheId: 'binance' };
  const bars = await getBars({
    provider: mirror, providerId: 'binancevision', symbol: 'BTCUSDT', interval: '1m', from, to,
  });
  return {
    pass: p.calls === before && bars.length === 501,
    info: `镜像取数新增请求 ${p.calls - before} 次（应为 0）· ${bars.length} 根`,
  };
});

add('缓存体检：正价放行，负价 / 零价 / NaN 一律判脏', () => {
  const good = { t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 0 };
  return {
    pass: !hasInvalidPrice([good])
      && hasInvalidPrice([{ ...good, l: -1 }])
      && hasInvalidPrice([{ ...good, o: 0 }])
      && hasInvalidPrice([{ ...good, c: NaN }])
      && hasInvalidPrice([]) === false,
    info: 'ok',
  };
});

add('旧版减法前复权的负价缓存：自动作废并整窗重取（自愈）', async () => {
  disk.clear();
  _resetMem();
  const p = mkProvider();
  const key = keyOf('binance', 'BTCUSDT', '1m');
  // 模拟 00700.HK 月线那种 -41 → 0.2 → 正价、2012 年前后穿过 0 的旧缓存
  disk.set(key, [
    [T0, -41.3, -41.2, -41.5, -41.3, 1],
    [T0 + STEP, 0.2, 0.8, 0.1, 0.75, 1],
    [T0 + 2 * STEP, 31.8, 38, 30, 37.9, 1],
  ]);
  const from = T0;
  const to = T0 + 2000 * STEP;
  const bars = await base(p, from, to);
  const clean = (b) => [b.o, b.h, b.l, b.c].every((v) => Number.isFinite(v) && v > 0);
  const diskRows = disk.get(key) || [];
  return {
    pass: p.calls >= 1 && bars.length > 100 && bars.every(clean)
      && diskRows.length > 100 && diskRows.every((r) => r.slice(1, 5).every((v) => v > 0)),
    info: `重取 ${p.calls} 次 · 返回 ${bars.length} 根 · 落盘 ${diskRows.length} 行`,
  };
});

/* 首屏「缓存优先」：readCachedBars 只读本地，不发任何请求 */
add('readCachedBars：磁盘有缓存时零请求返回（首屏先上图）', async () => {
  disk.clear();
  _resetMem();
  const key = keyOf('binance', 'BTCUSDT', '1m');
  disk.set(key, ALL.slice(0, 800).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));
  const p = mkProvider();
  const bars = await readCachedBars({
    provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 500,
  });
  return {
    pass: p.calls === 0 && bars.length === 500 && bars[bars.length - 1].t === T0 + 799 * STEP,
    info: `请求 ${p.calls} 次 / ${bars.length} 根 / 末根对=${bars[bars.length - 1].t === T0 + 799 * STEP}`,
  };
});

add('readCachedBars：内存命中连磁盘都不读', async () => {
  disk.clear();
  _resetMem();
  // 先正常取一次，让它进内存层；随后把磁盘清掉
  const p = mkProvider();
  await base(p, T0 + 100 * STEP, T0 + 400 * STEP);
  disk.clear();
  const reads = [];
  const orig = globalThis.window.native.cacheRead;
  globalThis.window.native.cacheRead = async (k) => { reads.push(k); return orig(k); };
  const bars = await readCachedBars({
    provider: p, providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 100,
  });
  globalThis.window.native.cacheRead = orig;
  return { pass: bars.length === 100 && reads.length === 0, info: `磁盘读 ${reads.length} 次 / ${bars.length} 根` };
});

add('readCachedBars：memOnly 不落磁盘（供同步路径用）', async () => {
  disk.clear();
  _resetMem();
  const key = keyOf('binance', 'BTCUSDT', '1m');
  disk.set(key, ALL.slice(0, 300).map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]));
  const bars = await readCachedBars({
    provider: mkProvider(), providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 100, memOnly: true,
  });
  return { pass: bars.length === 0, info: `${bars.length} 根（磁盘不该被读）` };
});

add('readCachedBars：负价脏缓存当作没有（不让脏图上屏）', async () => {
  disk.clear();
  _resetMem();
  disk.set(keyOf('binance', 'BTCUSDT', '1m'), [[T0, -1, -1, -1, -1, 1]]);
  const bars = await readCachedBars({
    provider: mkProvider(), providerId: 'binance', symbol: 'BTCUSDT', interval: '1m', limit: 100,
  });
  return { pass: bars.length === 0, info: `${bars.length} 根` };
});

/* 港股 1h 的「幽灵周六」：上游把另一年的数据写成了周六，进了缓存就再也删不掉
 * （合并只增不删）。读缓存时必须把它筛掉，否则价格轴被拉高一倍、图上悬着几簇蜡烛。 */
add('缓存中的周末幽灵 K 线：读出来就丢掉', async () => {
  disk.clear();
  _resetMem();
  const BJ = (y, m, d, hh = 0, mm = 0) => Math.floor(Date.UTC(y, m - 1, d, hh - 8, mm) / 1000);
  const rows = [
    [BJ(2026, 9, 25, 10, 30), 430, 432, 429, 431, 100],
    [BJ(2026, 9, 25, 11, 30), 431, 433, 430, 432, 100],
    [BJ(2026, 9, 26, 10, 30), 645, 653, 643, 647, 100],   // 周六幽灵
    [BJ(2026, 9, 26, 11, 30), 647, 650, 646, 648, 100],   // 周六幽灵
    [BJ(2026, 9, 28, 10, 30), 441, 447, 439, 440, 100],
  ];
  disk.set(keyOf('eastmoney', '00700.HK', '1h'), rows);
  const p = { isStock: true, klines: async () => [] };      // 不发请求，只读缓存
  const bars = await getBars({
    provider: p, providerId: 'eastmoney', symbol: '00700.HK', interval: '1h', limit: 100,
  });
  const sat = bars.filter((b) => new Date(b.t * 1000).getUTCDay() === 6).length;
  const max = Math.max(...bars.map((b) => b.c));
  return {
    pass: bars.length === 3 && sat === 0 && max < 500,
    info: `${bars.length} 根 / 周六 ${sat} / 最高收盘 ${max}`,
  };
});

/* 日线只有 1~2 根 = 上游给的当日快照（Yahoo 的部分中国指数、东财的美股 ETF 都这样）。
 * 以前会被当成「加载成功」，图上画成一根撑满 y 轴的巨柱。 */
add('快照判据：日线 1~2 根算无效，5 根以上正常，分钟线不管', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * 86400, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  return {
    pass: _tooShortHistory(mk(1), '1d') && _tooShortHistory(mk(2), '1M')
      && !_tooShortHistory(mk(5), '1d') && !_tooShortHistory(mk(1), '1h')
      && !_tooShortHistory([], '1d'),
    info: `1d×1=${_tooShortHistory(mk(1), '1d')} 1d×5=${_tooShortHistory(mk(5), '1d')} 1h×1=${_tooShortHistory(mk(1), '1h')}`,
  };
});

add('取数：上游只回 1 根日线 → 报「暂无历史」，不能当成功', async () => {
  disk.clear();
  _resetMem();
  const now = Math.floor(Date.now() / 1000);
  const p = { isStock: false, klines: async () => [{ t: now - 3600, o: 1, h: 1, l: 1, c: 1, v: 1 }] };
  let msg = '';
  try {
    await getBars({ provider: p, providerId: 'yahoo', symbol: '399006.SZ', interval: '1d', limit: 300 });
  } catch (e) { msg = e.message; }
  return { pass: /暂无 1d 历史/.test(msg), info: msg || '(没抛错)' };
});

add('取数：已有正常缓存时，上游只回快照不会把图弄坏', async () => {
  disk.clear();
  _resetMem();
  const now = Math.floor(Date.now() / 1000);
  const rows = Array.from({ length: 300 }, (_, i) => [now - (300 - i) * 86400, 1, 1, 1, 1, 1]);
  disk.set(keyOf('yahoo', '399006.SZ', '1d'), rows);
  const p = { isStock: false, klines: async () => [{ t: now - 3600, o: 9, h: 9, l: 9, c: 9, v: 1 }] };
  const bars = await getBars({ provider: p, providerId: 'yahoo', symbol: '399006.SZ', interval: '1d', limit: 300 });
  // 补最新那几根（窗口只有 3 根）时上游回 1 根是正常的：它确实是当日值，合并进来即可，
  // 关键是**历史 300 根一根都不能少**（以前会被 1 根整段替换掉）
  return {
    pass: bars.length >= 300 && bars[bars.length - 1].c === 9,
    info: `${bars.length} 根 / 末根 ${bars[bars.length - 1].c}`,
  };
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
