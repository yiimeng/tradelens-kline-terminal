/* /api/bars 服务端落库纯逻辑回归（不联网、不启服务）
 *
 * 覆盖：标的 id 白名单（防 SSRF）、两个上游的 URL 与字段序（东财「开,收,高,低」
 * 极易写反）、合并去重、缺口容差、紧凑 key、以及磁盘不可写时的整体降级。
 *
 * 跑法：node test/unit-serverbars.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TWO_YEARS, PAGE_LIMIT, MAX_BARS,
  intervalInfo, parseSymbolId, upstreamUrl,
  parseBinanceRows, parseEastmoneyRows, emTimeToSec,
  mergeCompact, findGaps, encodeKey, ymdBefore, createStore,
} from '../mobile/bars-store.mjs';

const R = [];
const test = (name, fn) => R.push({ name, fn });

const row = (t, o = 100, h = 102, l = 99, c = 101, v = 7, q = 700) => [t, o, h, l, c, v, q];

test('起步范围：只收日线/小时线，2 年窗口与页上限固定', () => {
  const d = intervalInfo('1d');
  const h = intervalInfo('1h');
  const m = intervalInfo('60m');
  return {
    pass: d.step === 86400 && d.klt === 101 && h.step === 3600 && h.bn === '1h'
      && m.klt === 60 && !intervalInfo('5m') && !intervalInfo('1w')
      && TWO_YEARS === 2 * 365 * 86400 && PAGE_LIMIT === 1000 && MAX_BARS === 20000,
    info: `1d=${d.step}s / 1h=${h.bn} / 60m=klt${m.klt}`,
  };
});

test('标的 id 白名单：加密 / 东财 / 外汇 fqt=0，并挡住拼接攻击', () => {
  const a = parseSymbolId('crypto:BTCUSDT');
  const b = parseSymbolId('em:1.600519');
  const c = parseSymbolId('em:119.EURUSD');
  const d = parseSymbolId('em:133.USDCNH');
  const bad = [
    'crypto:BTCUSDT&x=http://evil', 'em:1.600519/../../x',
    'http://evil.com/x', '', null,
  ];
  return {
    pass: a.kind === 'crypto' && a.sym === 'BTCUSDT'
      && b.kind === 'eastmoney' && b.secid === '1.600519' && b.fqt === 1
      && c.fqt === 0 && d.fqt === 0 && bad.every((x) => parseSymbolId(x) === null),
    info: `外汇 fqt=${c.fqt}/${d.fqt}，股票 fqt=${b.fqt}，非法 ${bad.length} 个全挡住`,
  };
});

test('上游 URL：币安 startTime 分页 / 东财 klt+fqt+end / limit 有上限', () => {
  const bn = parseSymbolId('crypto:BTCUSDT');
  const em = parseSymbolId('em:119.EURUSD');
  const u1 = upstreamUrl(bn, '1h', { startTimeMs: 1730000000000, limit: 1000 });
  const u2 = upstreamUrl(em, '1d', { endYmd: '20250101', limit: 1000 });
  const u3 = upstreamUrl(bn, '1d', { limit: 99999 });
  return {
    pass: /^https:\/\/data-api\.binance\.vision\/api\/v3\/klines/.test(u1)
      && /symbol=BTCUSDT/.test(u1) && /interval=1h/.test(u1)
      && /startTime=1730000000000/.test(u1) && /limit=1000/.test(u1)
      && /^https:\/\/push2his\.eastmoney\.com\//.test(u2)
      && /secid=119\.EURUSD/.test(u2) && /klt=101/.test(u2) && /fqt=0/.test(u2)
      && /end=20250101/.test(u2) && /lmt=1000/.test(u2)
      && /limit=1000/.test(u3),
    info: `${u1.slice(0, 58)}… | ${u2.slice(0, 58)}…`,
  };
});

test('币安字段序：毫秒转秒、[o,h,l,c,v,q] 不串位', () => {
  const bars = parseBinanceRows([
    [1700000000000, '100', '102', '99', '101', '7', 0, '700'],
    [1700003600000, '101', '104', '100', '103', '8', 0, '820'],
    [0, '1', '2', '3', '4', '5', 0, '6'],       // 脏行要跳过
  ]);
  return {
    pass: bars.length === 2 && bars[0][0] === 1700000000
      && JSON.stringify(bars[0]) === JSON.stringify(row(1700000000, 100, 102, 99, 101, 7, 700))
      && bars[1][4] === 103 && bars[1][6] === 820,
    info: JSON.stringify(bars[0]),
  };
});

test('东财字段序：「开,收,高,低」要翻成 [o,h,l,c]，北京时间减 8 小时', () => {
  // 2024-01-02 00:00 北京 = 1704124800 UTC 秒（1704153600 - 28800）
  const t = emTimeToSec('2024-01-02');
  const bars = parseEastmoneyRows(['2024-01-02,10,12,13,9,100,1200']);
  return {
    pass: t === 1704124800 && bars.length === 1
      && JSON.stringify(bars[0]) === JSON.stringify([1704124800, 10, 13, 9, 12, 100, 1200]),
    info: `t=${t} · ${JSON.stringify(bars[0])}`,
  };
});

test('东财 60m 带时分的时间串同样对齐', () => {
  const t = emTimeToSec('2026-11-10 10:30');
  const plain = emTimeToSec('2026-11-10');
  return {
    pass: Number.isFinite(t) && t - plain === 10 * 3600 + 30 * 60,
    info: `10:30 比当日 00:00 多 ${(t - plain) / 60} 分钟`,
  };
});

test('mergeCompact：按 t 去重、新数据覆盖旧值、升序、截断到 MAX_BARS', () => {
  const a = mergeCompact([row(1), row(2)], [row(2, 200, 202, 199, 201), row(3)]);
  const big = mergeCompact([], Array.from({ length: MAX_BARS + 50 }, (_, i) => row(i + 1)));
  return {
    pass: a.length === 3 && a[0][0] === 1 && a[1][4] === 201 && a[2][0] === 3
      && big.length === MAX_BARS && big[0][0] === 51 && big[MAX_BARS - 1][0] === MAX_BARS + 50,
    info: `合并 ${a.length} 根（t=2 的收被覆盖为 ${a[1][4]}），大序列裁到 ${big.length} 根`,
  };
});

test('findGaps：加密按 1.5 倍、股票按 10 倍容差（周末不算缺口）', () => {
  const bars = [row(0), row(3600), row(10800)];
  const crypto = findGaps(bars, 3600, 1.5);
  const stock = findGaps([row(0), row(3 * 86400)], 86400, 10);
  return {
    pass: crypto.length === 1 && crypto[0][0] === 3600 && crypto[0][1] === 10800
      && stock.length === 0,
    info: `加密缺口 ${JSON.stringify(crypto)}，股票跨 3 天缺口 ${stock.length} 个`,
  };
});

test('encodeKey：稳定、无路径分隔符，两个 key 不碰撞', () => {
  const a = encodeKey('crypto:BTCUSDT', '1d');
  const b = encodeKey('crypto:BTCUSDT', '1h');
  return {
    pass: a === encodeKey('crypto:BTCUSDT', '1d') && a !== b
      && !/[/\\]/.test(a) && a.length > 0,
    info: `${a} / ${b}`,
  };
});

test('ymdBefore：东财日线翻页往前一天', () => {
  return {
    pass: ymdBefore(1704124800) === '20240101',
    info: `北京 2024-01-02 → end=${ymdBefore(1704124800)}`,
  };
});

test('createStore：可写目录能原子写入并读回', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-bars-test-'));
  try {
    const store = createStore(dir);
    const doc = { v: 1, bars: [row(1), row(2)] };
    const ok = store.write('k1', doc);
    const got = store.read('k1');
    const st = store.stats();
    return {
      pass: store.available && ok && got && got.bars.length === 2
        && got.bars[1][0] === 2 && st.keys === 1 && st.bytes > 0,
      info: `available=${store.available} keys=${st.keys} bytes=${st.bytes}`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStore：磁盘不可用（forceOff）时整体降级且不抛错', () => {
  const store = createStore('/this/path/does/not/need/to/exist', { forceOff: true });
  let threw = false;
  let read = 'unset';
  let wrote = true;
  try {
    read = store.read('k');
    wrote = store.write('k', { bars: [] });
  } catch { threw = true; }
  return {
    pass: !store.available && !threw && read === null && wrote === false
      && store.stats().keys === 0,
    info: `available=${store.available} read=${read} write=${wrote}`,
  };
});

const results = R.map((x) => {
  try { return { name: x.name, ...x.fn() }; }
  catch (e) { return { name: x.name, pass: false, info: String(e.message || e) }; }
});
const pass = results.filter((x) => x.pass).length;
const failed = results.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of results) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${results.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
