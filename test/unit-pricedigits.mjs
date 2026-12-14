/* 价格小数位：按刻度步长自适应（纯 Node）
 *
 * 背景（2026-11-10 用户反馈）：USDC/USDT 的价格坐标要 5 位小数才够。
 * 实测 1h 值域 1.00069~1.00171、刻度步长 0.0001，原来 priceDigits(1.0)=3
 * 会把 11 档全写成 1.001。
 *
 * 跑法：node test/unit-pricedigits.mjs
 */
import { digitsForStep, fmtPrice, priceDigits, isStablePair, STABLE_DIGITS } from '../src/js/util.js';
import {
  digitsForStep as mobileDigitsForStep,
  isStablePair as mobileIsStablePair,
} from '../mobile/js/util.js';
import { Chart } from '../src/js/chart.js';
import { PriceScale } from '../src/js/scales.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });

const USDC_LO = 1.00069;
const USDC_HI = 1.00171;
const H = 862;

function mainPane(lo, hi, log = false) {
  const scale = new PriceScale();
  scale.log = log;
  scale.auto = false;
  scale.setFrame(0, H);
  scale.min = lo;
  scale.max = hi;
  return { scale, top: 0, height: H, kind: 'main' };
}

/** 从真实刻度序列里取最密的一对，复现 chart.js::_syncAxisDigits 的取法 */
function minStep(ticks) {
  let step = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    const d = Math.abs(ticks[i] - ticks[i - 1]);
    if (d > 0 && (!step || d < step)) step = d;
  }
  return step;
}

const c = Object.create(Chart.prototype);
const ticksOf = (pane) => c._priceTicks(pane);

test('步长 → 位数：稳定币对给 5 位，大步长标的不加位', () => {
  const cases = [
    [0.0001, 3, 5],      // USDCUSDT 1h 实测
    [0.00002, 3, 5],     // 放大局部
    [0.001, 3, 4],
    [0.01, 3, 3],
    [0.5, 3, 3],
    [200, 2, 2],         // BTC 对照
    [0, 3, 3],           // 没刻度步长
    [NaN, 3, 3],
    [1e-9, 3, 8],        // 上限 8，不能无限加位
  ];
  const bad = cases.filter(([s, b, want]) => digitsForStep(s, b) !== want);
  return {
    pass: bad.length === 0,
    info: bad.length ? JSON.stringify(bad) : cases.map(([s, , d]) => `${s}→${d}`).join(' '),
  };
});

test('桌面 / 移动端两份 util 的位数口径一致', () => {
  const steps = [0.00002, 0.0001, 0.001, 0.01, 0.5, 1, 200, 0, NaN];
  const bad = steps.filter((s) => digitsForStep(s, 3) !== mobileDigitsForStep(s, 3));
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${steps.length} 组一致` };
});

test('fixedDigits 是下限：外汇 4 位遇到更密刻度可升到 5 位', () => {
  return {
    pass: digitsForStep(0.0001, 4) === 5 && digitsForStep(200, 4) === 4,
    info: `窄=${digitsForStep(0.0001, 4)} 位，正常=${digitsForStep(200, 4)} 位`,
  };
});

test('USDCUSDT 真实值域：11 档刻度不再糊成同一个 1.001', () => {
  const ticks = ticksOf(mainPane(USDC_LO, USDC_HI));
  const step = minStep(ticks);
  const old = ticks.map((v) => fmtPrice(v, priceDigits(USDC_HI)));
  const now = ticks.map((v) => fmtPrice(v, digitsForStep(step, priceDigits(USDC_HI))));
  return {
    pass: ticks.length >= 8 && new Set(old).size < ticks.length
      && new Set(now).size === ticks.length && /^\d+\.\d{5}$/.test(now[0].replace(/,/g, '')),
    info: `${ticks.length} 档：旧 ${new Set(old).size} 种(${old[0]}) → 新 ${new Set(now).size} 种(${now.slice(0, 3).join(',')})`,
  };
});

test('放大到更窄值域（步长 0.00002）仍是 5 位且不重复', () => {
  const ticks = ticksOf(mainPane(1.00069, 1.00089));
  const now = ticks.map((v) => fmtPrice(v, digitsForStep(minStep(ticks), 3)));
  return {
    pass: new Set(now).size === ticks.length && /^\d+\.\d{5}$/.test(now[0]),
    info: `${ticks.length} 档：${now.slice(0, 4).join(',')}`,
  };
});

test('BTC 对照：位数保持 2，刻度依旧可区分', () => {
  const ticks = ticksOf(mainPane(74000, 76000));
  const d = digitsForStep(minStep(ticks), priceDigits(76000));
  const now = ticks.map((v) => fmtPrice(v, d));
  return {
    pass: d === 2 && new Set(now).size === ticks.length,
    info: `${d} 位 · ${ticks.length} 档 · ${now[0]}`,
  };
});

test('对数坐标下同样按最密的一对补位（VOO 长历史不退化为 2 位）', () => {
  const ticks = ticksOf(mainPane(310, 640, true));
  const d = digitsForStep(minStep(ticks), priceDigits(640));
  const now = ticks.map((v) => fmtPrice(v, d));
  return {
    pass: d === 2 && new Set(now).size === ticks.length,
    info: `log ${ticks.length} 档 · ${d} 位 · 最小步长 ${minStep(ticks).toFixed(2)}`,
  };
});

test('_syncAxisDigits：USDC 提升、切回 BTC 自动降回，不残留', () => {
  const chart = Object.create(Chart.prototype);
  chart.valueUnit = null;
  chart.fixedDigits = null;
  const usdcBars = [{ t: 1, o: 1.0008, h: USDC_HI, l: USDC_LO, c: 1.0010, v: 1 }];
  const btcBars = [{ t: 1, o: 75000, h: 76000, l: 74000, c: 75200, v: 1 }];

  chart.bars = usdcBars;
  chart.digits = 3;
  chart.panes = [mainPane(USDC_LO, USDC_HI)];
  chart._syncAxisDigits();
  const usdcDigits = chart.digits;

  chart.bars = btcBars;
  chart.digits = 2;
  chart.panes = [mainPane(74000, 76000)];
  chart._syncAxisDigits();
  const btcDigits = chart.digits;

  return {
    pass: usdcDigits === 5 && btcDigits === 2,
    info: `USDC=${usdcDigits} 位 → BTC=${btcDigits} 位`,
  };
});

test('宏观标的（valueUnit）不能被价格步长改写位数', () => {
  const chart = Object.create(Chart.prototype);
  chart.valueUnit = 'yi';
  chart.digits = 2;
  chart.bars = [{ t: 1, c: 1.0008 }];
  chart.panes = [mainPane(USDC_LO, USDC_HI)];
  chart._syncAxisDigits();
  return { pass: chart.digits === 2, info: `digits=${chart.digits}` };
});

test('稳定币对识别：只认 base/quote 都是稳定币，XRP / BTC / 外汇不误伤', () => {
  const yes = ['USDCUSDT', 'FDUSDUSDT', 'DAIUSDT', 'USDTUSDC', 'TUSDUSDT', 'crypto:USDCUSDT'];
  const no = ['BTCUSDT', 'XRPUSDT', 'ETHBTC', 'EURUSD', 'EURUSD.FX', 'em:1.600519', '', null];
  const ok = yes.every((s) => isStablePair(s) && mobileIsStablePair(s))
    && no.every((s) => !isStablePair(s) && !mobileIsStablePair(s));
  return { pass: ok, info: `命中 ${yes.length} 个 / 排除 ${no.length} 个，双端一致` };
});

test('自选列表报价：稳定币对 5 位，其它标的保持默认位数', () => {
  const digitsOf = (s) => (isStablePair(s) ? STABLE_DIGITS : undefined);
  const stable = fmtPrice(1.00136, digitsOf('USDCUSDT'));
  const btc = fmtPrice(74740.01, digitsOf('BTCUSDT'));
  const xrp = fmtPrice(1.098, digitsOf('XRPUSDT'));
  return {
    pass: stable === '1.00136' && btc === '74,740.01' && xrp === '1.098' && STABLE_DIGITS === 5,
    info: `USDC=${stable} · BTC=${btc} · XRP=${xrp}`,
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
