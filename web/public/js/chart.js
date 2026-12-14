/* TradeLens 图表引擎
 *
 * 单实例 = 一个完整图表：主图 K 线 + 若干副图指标 + 右侧价格轴 + 底部时间轴。
 * 双层 canvas：base 画静态内容（网格/K线/指标/画线），overlay 画十字光标与图例，
 * 鼠标移动时只重绘 overlay。
 */

import { TimeScale, PriceScale } from './scales.js';
import { THEMES, UPDOWN, SERIES_COLORS, clamp, fmtPrice, fmtVol, fmtAxisTime, fmtFullTime, niceStep, hexA, uid, cleanWick, digitsForStep } from './util.js';
import { fmtMacroValue } from './macro.js';
import { macroDeltaText } from './macroSymbol.js';

/** 经济数据（宏观）的数值文案：单位随指标走（%、点、亿元、万人） */
const macroText = (unit, digits, v) => (Number.isFinite(v)
  ? fmtMacroValue({ unit: unit || 'pct', digits: digits == null ? 1 : digits }, v)
  : '--');
/** 价格轴只有几十像素宽，金额/人数的单位空格省掉，免得「12,734 亿」被裁 */
const axisMacroText = (unit, digits, v) => macroText(unit, digits, v).replace(/\s+/g, '');
import { INDICATORS, compileIndicator, INDICATOR_ORDER } from './indicators.js';
import { nextSessionTime } from './feed.js';
import { DrawingLayer, TOOLS } from './drawings.js';
import { buildGrid, accumulate as accumulateProfile, pointOfControl, valueArea } from './vprofile.js';

/** 副图里的「百分比点位」格式化（Coinbase 溢价这类指标用） */
const fmtPctPoint = (v, digits = 3) => (Number.isFinite(v)
  ? `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`
  : '--');

/** 圆角矩形（Canvas 的 roundRect 在旧内核上没有，统一走这个） */
function rr(ctx, x, y, w, h, r) {
  const k = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + k, y);
  ctx.arcTo(x + w, y, x + w, y + h, k);
  ctx.arcTo(x + w, y + h, x, y + h, k);
  ctx.arcTo(x, y + h, x, y, k);
  ctx.arcTo(x, y, x + w, y, k);
  ctx.closePath();
}

/** 大额美元缩写（$1.24B / $980万），图例与标签共用 */
const fmtUsdShort = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return '$0';
  const a = Math.abs(n);
  if (a >= 1e8) return `$${(n / 1e8).toFixed(2)}亿`;
  if (a >= 1e4) return `$${(n / 1e4).toFixed(0)}万`;
  return `$${n.toFixed(0)}`;
};

const FONT = '-apple-system, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif';
/** 策略标记色：中性蓝 / 橙，不跟涨跌红绿混淆 */
const STRATEGY_BUY = '#2962ff';
const STRATEGY_SELL = '#f59e0b';
const AXIS_W = 68;
const AXIS_H = 26;
/** 未来时间坐标至少准备这么多根（用户要求 ≥200），页面按宽度只画看得见的刻度 */
const FUTURE_BARS = 256;
/* 价格指示线的淡色口径：色相沿用 K 线涨跌色 / accent，整体压到很淡（用户 2026-11-10 定）。
 * 只调透明度，不换颜色，改这里就能整体调浓淡。 */
const PRICE_TAG_BG_ALPHA = 0.12;     // 价签底色：很淡的同色
const PRICE_TAG_FG_ALPHA = 0.72;     // 价签文字：同色但足以辨认
const PRICE_LINE_ALPHA = { dark: 0.30, light: 0.22, ext: 0.25 };
const PANE_GAP = 6;

/** HTF 周期选择（0 Auto,1 15m,2 30m,3 1h,4 4h,5 1D,6 1W,7 1M）→ 秒数或 'month' */
function htfSpan(idx, interval) {
  if (idx === 7) return 'month';
  if (idx === 0) {
    if (['1m', '5m', '15m', '30m', '1h'].includes(interval)) return 86400;
    if (interval === '4h') return 604800;
    return 'month';
  }
  return ({ 1: 900, 2: 1800, 3: 3600, 4: 14400, 5: 86400, 6: 604800 })[idx] || 86400;
}

// 图例上的数据源名。不要写成二元三目，否则新增数据源会全部显示成 Gate
const PROVIDER_LABEL = {
  binance: 'Binance', binancevision: 'Binance Vision', binanceus: 'Binance US',
  binancefut: '币安合约',
  okx: 'OKX', gate: 'Gate', lbank: 'LBank',
  eastmoney: '东方财富',
  ths: '同花顺', sinaus: '新浪美股', macro: '东财宏观',
  infoway: 'Infoway', infowaystock: 'Infoway', metal: '贵金属',
  yahoo: '雅虎财经', yahoofx: '雅虎外汇',
};
const providerLabel = (id) => PROVIDER_LABEL[id] || id || '';

/* 指标图例的收起状态。存在本地：用户把主图图例收起来通常是因为屏幕小 / 指标多，
 * 这是长期偏好，重启后不该又铺开。 */
const LEGEND_KEY = 'tl.legend.collapsed';
const readLegendCollapsed = () => {
  try { return localStorage.getItem(LEGEND_KEY) === '1'; } catch { return false; }
};
const saveLegendCollapsed = (v) => {
  try { localStorage.setItem(LEGEND_KEY, v ? '1' : '0'); } catch { /* 隐私模式 */ }
};

/* 主图对数坐标。同样是长期偏好：看长周期的人一旦切到 log 就不想每次重开 */
const LOG_KEY = 'tl.chart.log';
const readLogScale = () => {
  try { return localStorage.getItem(LOG_KEY) === '1'; } catch { return false; }
};
const saveLogScale = (v) => {
  try { localStorage.setItem(LOG_KEY, v ? '1' : '0'); } catch { /* 隐私模式 */ }
};

/* 坐标轴刻度生成 —— 对齐 TradingView lightweight-charts 的口径 ----------------------
 *
 * 纵轴 price-tick-span-calculator.ts + price-tick-mark-builder.ts：
 *   步长从 10^ceil(log10(range)) 出发反复除以 [2,2.5,2]（三种排列取最小），
 *   因此永远落在 1/2/2.5/5/10 系列；刻度从 high-high%span 起按 span 递减，
 *   每档都是 span 的整数倍。对数轴逐根重算 span（随价格降低而变小）。
 *   只做「太挤就跳过」的重叠防护，没有任何间距倍率硬标准。
 *
 * 横轴 time-scale-point-weight-generator.ts + tick-marks.ts：
 *   每个索引按「跨过的最大日历边界」打权重（年/月/日/时/分），
 *   按权重从高到低分层加入刻度，只保留与左右刻度索引间距足够的点。
 */

export const PRICE_DIVIDERS = [[2, 2.5, 2], [2, 2, 2.5], [2.5, 2, 2]];

/** 10^k 反复除以 dividers，直到 span 不再大于 maxTickSpan * 当前 divisor */
export function priceTickSpan(range, maxTickSpan, dividers) {
  let span = 10 ** Math.ceil(Math.log10(Math.max(range, 1e-12)));
  let i = 0;
  let c = dividers[0];
  for (let guard = 0; guard < 200 && span >= maxTickSpan * c && span > 1e-12; guard += 1) {
    span /= c;
    c = dividers[++i % dividers.length];
  }
  return span;
}

const minPriceSpan = (range, target) => Math.min(
  ...PRICE_DIVIDERS.map((d) => priceTickSpan(range, target, d)),
);

/** 统一生成线性/对数价格刻度（纯函数，只依赖 scale 的 min/max/v2y） */
export function priceTicks(scale, height, opts = {}) {
  const lo = scale.min;
  const hi = scale.max;
  if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) return [];
  const h = Math.max(80, height);
  const want = clamp(Math.round(h / 52), 4, 28);
  const target = (hi - lo) / want;
  const minPx = h / (want * 1.6);
  // 裸 PriceScale（单测用 call(null, pane) 调）可能没有 setFrame，v2y 全都相等；
  // 这时只按数值步长生成，不做像素避让，否则只剩第一档
  const yRange = Math.abs(scale.v2y(hi) - scale.v2y(lo));
  const usePixelGuard = Number.isFinite(yRange) && yRange > 1;
  const out = [];
  let span = minPriceSpan(hi - lo, target);
  // 宏观指标的假精度防护沿用原有口径
  if (opts.format === 'macro' && opts.macroUnit !== 'pct' && opts.macroUnit !== 'r') {
    span = Math.max(span, 10 ** -(opts.digits == null ? 1 : opts.digits));
  }
  let v = hi - (hi % span);
  let prevY = null;
  for (let n = 0; n < 400 && v >= lo && span > 0; n += 1) {
    const y = scale.v2y(v);
    if (!usePixelGuard || prevY === null || Math.abs(y - prevY) >= minPx) {
      out.push(Number((Math.abs(v) < span * 1e-6 ? 0 : v).toPrecision(12)));
      prevY = y;
    }
    if (scale.log) {
      // 目标数值跨度与当前价格成正比（log 等分），但步长仍取整齐档位
      const localTarget = Math.max(target * (v / hi), (hi - lo) * 1e-9);
      span = minPriceSpan(hi - lo, localTarget);
    }
    v = Number((v - span).toPrecision(12));
  }
  return out.sort((a, b) => a - b);
}

export const TIME_WEIGHT = {
  YEAR: 50, MONTH: 40, DAY: 30,
  H12: 26, H6: 25, H3: 24, H1: 23, M30: 22, M5: 21, M1: 20,
  SECOND: 10, NONE: 0,
};

/** 相邻两根跨过的最大日历边界（本地时区，与项目时间显示口径一致） */
export function timeWeightOf(curT, prevT) {
  const a = new Date(curT * 1000);
  const b = new Date(prevT * 1000);
  if (a.getFullYear() !== b.getFullYear()) return TIME_WEIGHT.YEAR;
  if (a.getMonth() !== b.getMonth()) return TIME_WEIGHT.MONTH;
  if (a.getDate() !== b.getDate()) return TIME_WEIGHT.DAY;
  const divisors = [
    [12 * 3600, TIME_WEIGHT.H12], [6 * 3600, TIME_WEIGHT.H6],
    [3 * 3600, TIME_WEIGHT.H3], [3600, TIME_WEIGHT.H1],
    [1800, TIME_WEIGHT.M30], [300, TIME_WEIGHT.M5],
    [60, TIME_WEIGHT.M1], [1, TIME_WEIGHT.SECOND],
  ];
  for (const [sec, w] of divisors) {
    if (Math.floor(curT / sec) !== Math.floor(prevT / sec)) return w;
  }
  return TIME_WEIGHT.NONE;
}

/** 标签按权重取最短形式（TradingView default-tick-mark-formatter.ts 口径） */
export function fmtTimeTick(tSec, weight) {
  const d = new Date(tSec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  if (weight >= TIME_WEIGHT.YEAR) return String(d.getFullYear());
  if (weight >= TIME_WEIGHT.MONTH) return `${d.getMonth() + 1}月`;
  if (weight >= TIME_WEIGHT.DAY) return `${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export class Chart {
  constructor(host, opts = {}) {
    this.host = host;
    this.symbol = opts.symbol || 'BTCUSDT';
    this.interval = opts.interval || '1h';
    this.providerName = opts.provider || 'binance';
    this.themeName = opts.theme || 'light';
    this.updown = opts.updown || 'cn';

    this.bars = [];
    this.indicators = [];
    this.compiled = [];
    this.legendCollapsed = readLegendCollapsed();
    this.drawings = new DrawingLayer(this);
    this.timeScale = new TimeScale();
    this.mainScale = new PriceScale();
    this.mainScale.log = readLogScale();   // 必须在 new PriceScale() 之后
    this.panes = [{ id: 'main', kind: 'main', scale: this.mainScale, series: [], top: 0, height: 1 }];

    this.mainRatio = 0.66;
    this.mainRatioCustom = false;
    this.hover = null;
    this.tool = null;
    this.pending = null;
    this.drag = null;
    this.digits = 2;
    // 外汇固定 4 位小数：自动推断会把 1.1140 写成 1.114，价格轴与十字光标都要一致
    this.fixedDigits = null;
    // 宏观标的：数值不是「价格」，坐标轴/图例要按 %、点、亿元、万人格式化。
    // 由 app 在 setData 之前设好；普通标的保持 null（默认价格格式）。
    this.valueUnit = null;
    this.valueDigits = null;
    // 图例标题：宏观 symbol 是 MACRO:cn_cpi 这种内部编码，界面上要显示中文名
    this.displayName = null;
    this.replay = { active: false, index: 0, playing: false, speed: 1, timer: null };
    this.onNeedHistory = null;
    this._noMoreHistory = false;   // 数据源没有更早的 K 线了（换标的后在 setData 里复位）
    // 美股盘前/盘后价：只是一个「价位」，不参与 K 线，标在价格轴上（见 _drawExtPrice）
    this.extPrice = null;
    // 实时最新价：由 app 在 ticker 轮询 / WS 逐笔时写入，为空则回退最后一根收盘价
    this.livePrice = null;
    this._livePriceMark = null;
    // 策略视图：由右侧策略面板写入，图表只负责画，不做任何计算
    this.strategy = null;                 // { mode:'backtest'|'live', marks, ... }
    this.strategyOrders = [];            // 模拟盘常驻挂单（加仓单 / 埋单）
    // AI 策略关键点位（入场 / 出场 / 止损 / 止盈 / 支撑 / 阻力）：只画，不参与撮合
    this.aiLevels = [];
    this._aiLevelsKey = '';
    this._aiLevelMarks = [];
    // A 按钮在「值域包含挂单价」与「只贴合 K 线（舒适）」之间循环
    this.strategyFitOrders = true;
    this._autoTap = 0;
    this.strategyVisible = true;
    this.onChange = null;
    this.onHover = null;
    this.onToolDone = null;

    this._buildDom();
    this._bind();
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(host);
    this.resize();
  }

  /* --------------------------------------------------------------- 主题 */

  get theme() { return THEMES[this.themeName] || THEMES.light; }
  get colors() { return UPDOWN[this.updown] || UPDOWN.cn; }

  setTheme(name) {
    this.themeName = name;
    this.host.style.background = this.theme.bg;
    this.render();
    this.renderOverlay();
  }

  setUpDown(mode) {
    this.updown = mode;
    this.render();
    this.renderOverlay();
  }

  /**
   * 主图对数坐标开关。
   * 切换后要 resetAuto：线性下算出来的 min/max 拿到 log 下没意义（而且可能是负数，
   * 那样 v2y 的 log 分支会直接失效、看起来像「点了没反应」）。
   */
  setLogScale(on) {
    const next = Boolean(on);
    if (this.mainScale.log === next) return;
    this.mainScale.log = next;
    if (next && this.mainScale.min <= 0) {
      this.mainScale.min = Math.max(this.mainScale.max * 1e-6, 1e-9);
    }
    this.mainScale.resetAuto();
    saveLogScale(next);
    this.render();
    this.renderOverlay();
  }

  /* ---------------------------------------------------------------- DOM */

  _buildDom() {
    // host 是外部容器（grid 的格子），这里不再给它加绝对定位的类，否则会脱离网格布局
    this.host.classList.add('chart-host');
    this.host.style.background = this.theme.bg;

    this.base = document.createElement('canvas');
    this.base.className = 'chart-canvas';
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'chart-canvas chart-overlay';
    this.host.append(this.base, this.overlay);

    this.baseCtx = this.base.getContext('2d');
    this.overlayCtx = this.overlay.getContext('2d');
  }

  resize() {
    const rect = this.host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(220, Math.floor(rect.width));
    this.h = Math.max(160, Math.floor(rect.height));
    for (const c of [this.base, this.overlay]) {
      c.width = Math.round(this.w * dpr);
      c.height = Math.round(this.h * dpr);
      c.style.width = `${this.w}px`;
      c.style.height = `${this.h}px`;
    }
    this.baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._layout();
    this.render();
    this.renderOverlay();
  }

  get viewCount() {
    return this.replay.active ? Math.min(this.replay.index, this.bars.length) : this.bars.length;
  }

  _layout() {
    this.plotW = Math.max(40, this.w - AXIS_W);
    this.plotH = Math.max(40, this.h - AXIS_H);
    this.timeScale.width = this.plotW;
    this.timeScale.count = this.viewCount;

    const subs = this.panes.filter((p) => p.kind === 'sub');
    let y = 0;
    if (!subs.length) {
      this.panes[0].top = 0;
      this.panes[0].height = this.plotH;
    } else {
      const gapTotal = PANE_GAP * subs.length;          // 主图→副图1→…→副图n
      const avail = Math.max(40, this.plotH - gapTotal);
      // 用户拖过分隔条就用自己的比例，否则按副图数量取默认比例
      const defRatio = subs.length >= 2 ? 0.56 : 0.66;
      const ratio = this.mainRatioCustom ? clamp(this.mainRatio, 0.3, 0.88) : defRatio;
      // **先保证总量守恒**：mainH + n*subH + gaps === plotH。
      // 以前副图高度写死 `Math.max(56, ...)`，副图一多就撑破 plotH，
      // 最后几个 pane 掉到时间轴下面被盖住（4 图布局 + 4 个副图时必现，溢 51px）。
      // 现在主图最多让到 90px、副图最小 24px，仍放不下就继续等比压缩，绝不溢出。
      const MIN_SUB = 24;
      const minMain = Math.min(90, Math.max(30, avail * 0.4));
      const maxMain = Math.max(minMain, avail - subs.length * MIN_SUB);
      const mainH = clamp(Math.round(avail * ratio), minMain, maxMain);
      this.panes[0].top = 0;
      this.panes[0].height = mainH;
      y = mainH + PANE_GAP;
      const subH = Math.max(1, (avail - mainH) / subs.length);
      for (const p of subs) {
        p.top = y;
        p.height = subH;
        y += subH + PANE_GAP;
      }
    }
    for (const p of this.panes) p.scale.setFrame(p.top, p.height);
  }

  /* -------------------------------------------------------------- 数据 */

  /** 右侧策略面板算完回测后写入。策略信号是静态的，画在 base 层，不随 hover 重绘。 */
  setStrategy(result) {
    this.strategy = result || null;
    this._strategyViewKeyCached = null;   // 绕过签名缓存，强制重绘
    this.render();
    this.renderOverlay();
  }

  /**
   * 策略视图的「内容签名」：行情每 200ms 触发一次 apply()，内容没变就不该重复全量重绘。
   * 必须把 strategyVisible / strategyFitOrders 也算进去 —— 它们只改「画不画」，不改内容，
   * 漏了会让「显示买卖点」开关失效。
   */
  _strategyViewKey(view, lines) {
    const marks = view && Array.isArray(view.marks) ? view.marks : null;
    const head = marks && marks.length ? marks[0] : null;
    const last = marks && marks.length ? marks[marks.length - 1] : null;
    const lineKey = lines.map((l) => `${l.kind}:${l.price}:${l.pending ? 1 : 0}:${l.orderNo || 0}:${l.color || ''}`).join('|');
    return [
      view ? (view.mode || view.id || 'v') : 'none',
      marks ? marks.length : -1,
      head ? head.i : -1,
      last ? `${last.i}/${last.price}` : -1,
      this.strategyVisible ? 1 : 0,
      this.strategyFitOrders ? 1 : 0,
      lineKey,
    ].join('#');
  }

  /** 一次性写入「买卖点视图 + 常驻挂单线」；内容签名没变则跳过重绘 */
  setStrategyView(view, orders = []) {
    const lines = Array.isArray(orders) ? orders : [];
    const key = this._strategyViewKey(view, lines);
    this.strategy = view || null;
    this.strategyOrders = lines;
    if (key === this._strategyViewKeyCached) return;
    this._strategyViewKeyCached = key;
    this.render();
    this.renderOverlay();
  }

  /**
   * AI 策略的关键点位（入场 / 出场 / 止损 / 止盈 / 支撑 / 阻力）。
   * 与挂单线分开存放：挂单是「会成交的委托」，点位是「分析标注」，样式与语义都不同。
   * 传空数组即清除（切回普通策略 / 面板收起）。
   */
  setAiLevels(list) {
    const arr = Array.isArray(list)
      ? list.filter((l) => l && Number.isFinite(l.price) && l.price > 0)
      : [];
    this.aiLevels = arr;
    const key = arr.map((l) => `${l.kind}:${l.price}`).join('|');
    if (key === this._aiLevelsKey) return;
    this._aiLevelsKey = key;
    this.render();
    this.renderOverlay();
  }

  setData(bars, opts = {}) {
    const prevSpacing = this.timeScale.barSpacing;
    const prevCount = this.timeScale.count;
    const prevRight = this.timeScale.rightOffset;
    this.bars = bars;
    this.digits = bars.length
      ? (this.valueUnit ? (this.valueDigits == null ? 2 : this.valueDigits) : this._digitsFor(bars[bars.length - 1].c))
      : 2;
    this._noMoreHistory = false;   // 换了标的/周期，重新允许翻回更早
    this._historyBackoffUntil = 0;
    // count 永远对齐总根数：x()/indexAt() 都靠 count 定位「最后一根」，
    // 根数变了不同步，视口就会整体错位（最新几根直接画出屏幕）。
    this.timeScale.count = bars.length;
    if (opts.keepView === true) {
      // 后台无感更新：只换数据，视口一动不动。
      // rightOffset 是「距右边缘多少根」，根数一变同一个 offset 就换了位置，所以：
      //   · 用户停在最新（rightOffset ≥ 0，右侧只是留白）→ 保持 offset，新 K 线从右边正常挤进来；
      //   · 用户翻进历史（rightOffset 为负，最后一根已经在屏幕右侧之外）→ 按根数差补偿，
      //     画面钉在同一批蜡烛上，不会被「补了几根」拽走。
      this.timeScale.barSpacing = prevSpacing;
      if (prevCount > 0 && bars.length > 0 && prevRight < -2) {
        this.timeScale.rightOffset = prevRight + (bars.length - prevCount);
      }
      this.timeScale.clampOffset();
    } else {
      this.timeScale.barSpacing = opts.keepZoom ? prevSpacing : 8;
      // keepZoom：后台把同一段行情补齐时，保留缩放级别并回到最右侧，
      // 别把用户刚调好的视口重置成「全部塞进屏幕」
      this.timeScale.scrollToRealtime();
    }
    // 后台补数（keepView）会改动根数：用户正悬停时，同一像素对应的 K 线也变了
    if (opts.keepView === true) this._syncHover();
    this.rebuildIndicators();
    this._layout();
    this.render();
    this.renderOverlay();
  }

  prepend(older) {
    if (!older || !older.length) return;
    const lastT = this.bars.length ? this.bars[0].t : Infinity;
    const fresh = older.filter((b) => b.t < lastT);
    if (!fresh.length) return;
    this.bars = fresh.concat(this.bars);
    // 前插会让所有 K 线下标整体后移：策略买卖点存的 i 必须同步 +fresh.length，
    // 否则标记会漂到错误的蜡烛上（点成交列表定位也会偏）。
    // 只处理实盘视图：回测的 marks 每次 apply 都重算，不需要（也不该）平移。
    const sv = this.strategy;
    if (sv && sv.mode === 'live' && Array.isArray(sv.marks)) {
      for (const m of sv.marks) m.i += fresh.length;
    }
    // 注意：不要调 rightOffset。前插后索引与总数同步增长，(n-1-i) 不变，
    // 视口天然保持不动；再加偏移会把整张图推走。
    this.timeScale.count = this.viewCount;
    this._syncHover();       // 前插后同一根 K 线的下标 +fresh.length，光标要跟着改指
    this.rebuildIndicators();
    this.render();
    this.renderOverlay();
    return fresh.length;
  }

  updateBar(bar) {
    if (this.replay.active || !this.bars.length) return;
    const last = this.bars[this.bars.length - 1];
    if (bar.t === last.t) {
      this.bars[this.bars.length - 1] = bar;
      // 盘中轮询更新的仍是同一根 K 线：蜡烛变了，指标也必须跟着重算，
      // 否则 MA / VOL / VRVP / SMC 会一直停在上一笔的收盘值。
      this.rebuildIndicators();
    } else if (bar.t > last.t) {
      this.bars.push(bar);
      // 超过上限时裁掉最旧的一批；顺序很重要——必须「先裁剪再同步 count」，
      // 否则 count 会停留在裁剪前的根数，时间尺算出的索引越界，
      // 绘制层取到 undefined 直接抛错（长跑几小时后才会出现）。
      if (this.bars.length > 6000) this.bars = this.bars.slice(-5000);
      this.timeScale.count = this.viewCount;
      this.timeScale.clampOffset();
      // 新 K 线挤到右边：正悬停时同一像素对应的那根也变了，日期标签要跟着走
      this._syncHover();
      this.rebuildIndicators();
    } else {
      return;
    }
    this.digits = this.valueUnit
      ? (this.valueDigits == null ? 2 : this.valueDigits) : this._digitsFor(bar.c);
    this.render();
    this.renderOverlay();
  }

  /** 统一的「数值 → 文本」：普通标的按价格，宏观标的按指标量纲 */
  _fmtValue(v, digits = this.digits) {
    return this.valueUnit ? macroText(this.valueUnit, digits, v) : fmtPrice(v, digits);
  }

  _digitsFor(price) {
    if (this.fixedDigits != null) return this.fixedDigits;
    const a = Math.abs(price);
    if (a >= 10) return 2;
    if (a >= 1) return 3;
    if (a >= 0.1) return 4;
    if (a >= 0.01) return 5;
    if (a >= 0.001) return 6;
    if (a >= 0.0001) return 7;
    return 8;
  }

  /**
   * 主图价格位数跟随实际刻度步长。默认位数只看价格量级，窄区间会全糊成同一个数：
   * USDC/USDT 的 1.00069~1.00171 步长 0.0001，3 位小数会把 11 档全写成 1.001。
   * 写回 this.digits 是为了让价格轴、最新价/盘后价签、十字光标、OHLC 图例和 app 顶栏
   * 用同一套位数，不出现「轴上 1.00080、顶栏 1.001」。
   * 每次 render 都从价格量级重算基础值，切回大步长标的时会自动降回去。
   */
  _syncAxisDigits() {
    if (this.valueUnit || !this.bars.length) return;   // 宏观指标有自己的量纲
    const pane = this.panes[0];
    if (!pane || !pane.scale) return;
    const ticks = this._priceTicks(pane);
    let step = 0;
    for (let i = 1; i < ticks.length; i += 1) {
      const d = Math.abs(ticks[i] - ticks[i - 1]);
      if (d > 0 && (!step || d < step)) step = d;     // 对数轴相邻差不等，取最密的一对
    }
    const last = this.bars[this.bars.length - 1];
    const base = this.fixedDigits != null ? this.fixedDigits : this._digitsFor(last.c);
    this.digits = digitsForStep(step, base);
  }

  /* ------------------------------------------------------------ 指标 */

  addIndicator(type, params) {
    const def = INDICATORS[type];
    if (!def) return null;
    const full = {
      ...Object.fromEntries(def.params.map((p) => [p.key, p.def])),
      ...(params || {}),
    };
    // 完全相同的指标（同类型 + 同参数）不重复添加，避免连点几次叠一堆一样的。
    // 不同参数仍可并存（例如 MA(20) + MA(60)）。
    // 用 String 比较：下拉型参数是字符串（如最大痛点的 '24h'），Number('24h') 是 NaN，
    // 用 Number 比会让「同参数不重复添加」失效
    const dup = this.indicators.find((i) => i.type === type
      && def.params.every((p) => String(i.params[p.key]) === String(full[p.key])));
    if (dup) return dup;
    const used = this.indicators.filter((i) => i.type === type).length;
    const probe = def.compute(this.bars, full);
    const inst = {
      key: uid('ind'),
      type,
      params: full,
      colors: probe.map((_, i) => SERIES_COLORS[(used + i) % SERIES_COLORS.length]),
      visible: true,
    };
    this.indicators.push(inst);
    this.rebuildIndicators();
    this._layout();
    this.render();
    this.renderOverlay();
    this.emitChange();
    return inst;
  }

  /**
   * 外部异步数据到位后（比如市场宽度拉完 500 只成分股）重算并重绘所有指标。
   * 指标 compute 是同步的，数据通过模块级缓存注入，所以只能靠这个方法触发重算。
   */
  refreshIndicators() {
    this.rebuildIndicators();
    this._layout();
    this.render();
    this.renderOverlay();
  }

  removeIndicator(key) {
    this.indicators = this.indicators.filter((i) => i.key !== key);
    this.rebuildIndicators();
    this._layout();
    this.render();
    this.renderOverlay();
    this.emitChange();
  }

  toggleIndicator(key) {
    const inst = this.indicators.find((i) => i.key === key);
    if (!inst) return;
    inst.visible = inst.visible === false;
    this.rebuildIndicators();
    this._layout();
    this.render();
    this.renderOverlay();
    this.emitChange();
  }

  setIndicatorParams(key, params) {
    const inst = this.indicators.find((i) => i.key === key);
    if (!inst) return;
    inst.params = { ...inst.params, ...params };
    this.rebuildIndicators();
    this.render();
    this.renderOverlay();
    this.emitChange();
  }

  rebuildIndicators() {
    this.compiled = this.indicators
      .map((inst) => compileIndicator(this.bars, inst, this.symbol))
      .filter(Boolean)
      .filter((c) => c.visible);

    const subAll = this.compiled.filter((c) => c.pane === 'sub');
    const main = this.compiled.filter((c) => c.pane === 'main');

    // 一条有效值都没有的副图不占位置。
    // 典型是 VIX / 恐惧贪婪这种依赖境外数据的指标：源连不上时以前会留一个空白面板，
    // 用户看到的就是「提示在加载，加载完却什么都没有」，还以为是自己操作错了。
    // 数据一到 refreshIndicators 会重建，面板自然会冒出来。
    const hasValue = (c) => (c.series || []).some((s) => (s.values || []).some((v) => v != null));
    const sub = subAll.filter(hasValue);

    const prevSubScales = new Map(
      this.panes.filter((p) => p.kind === 'sub').map((p) => [p.id, p.scale]),
    );

    // pane.series 是「扁平化后的可绘制序列」，pane.items 保留指标对象用于图例
    this.panes = [{
      id: 'main',
      kind: 'main',
      scale: this.mainScale,
      items: main,
      series: main.flatMap((c) => c.series),
      // 宏观 K 线的主图也走 'macro' 格式：价格轴刻度、十字光标价签要用指标量纲
      format: this.valueUnit ? 'macro' : 'price',
      macroUnit: this.valueUnit || null,
      digits: this.valueUnit ? this.valueDigits : null,
      top: 0,
      height: 1,
    }];
    for (const c of sub) {
      this.panes.push({
        id: c.key,
        kind: 'sub',
        scale: prevSubScales.get(c.key) || new PriceScale(),
        items: [c],
        series: c.series,
        fixedScale: c.fixedScale,
        guides: c.guides,
        guideLabels: c.guideLabels,
        zones: c.zones,
        format: c.format,
        // 经济数据的量纲随指标走（% / 点 / 亿元 / 万人），坐标轴格式化要用它
        macroUnit: c.macroUnit || null,
        digits: c.digits,
        hideAxis: c.hideAxis === true,
        min0: c.min0 === true,
        includeZero: c.includeZero === true,
        top: 0,
        height: 1,
      });
    }
    // 关键：重建后 pane 的 top/height 被重置为 0/1，必须重新布局，
    // 否则后续 render 的裁剪高度变成 1px，整张图会「消失」（改参数/新K线/加载历史都会触发）
    this._layout();
  }

  /* ------------------------------------------------------ 坐标换算 */

  t2i(t) {
    const b = this.bars;
    if (!b.length) return 0;
    let lo = 0;
    let hi = b.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (b[mid].t === t) return mid;
      if (b[mid].t < t) lo = mid + 1; else hi = mid - 1;
    }
    if (lo <= 0) return 0;
    if (lo >= b.length) {
      const step = b.length > 1 ? b[b.length - 1].t - b[b.length - 2].t : 60;
      return (b.length - 1) + (t - b[b.length - 1].t) / step;
    }
    const t0 = b[lo - 1].t;
    const t1 = b[lo].t;
    return (lo - 1) + (t - t0) / (t1 - t0 || 1);
  }

  i2t(i) {
    const b = this.bars;
    if (!b.length) return Math.floor(Date.now() / 1000);
    const i0 = Math.floor(i);
    const f = i - i0;
    if (i0 < 0) {
      const step = b.length > 1 ? b[1].t - b[0].t : 60;
      return b[0].t + i * step;
    }
    if (i0 >= b.length - 1) {
      const step = b.length > 1 ? b[b.length - 1].t - b[b.length - 2].t : 60;
      return b[b.length - 1].t + (i - (b.length - 1)) * step;
    }
    return b[i0].t + (b[i0 + 1].t - b[i0].t) * f;
  }

  /**
   * 把任意时刻吸附到最近一根 K 线的**中心时刻**。
   * 画线工具的锚点必须落在 bar 中点上（index 取整 → i2t 回到该根的 t），
   * 否则方框会停在两根 K 线之间，量出来的根数也是小数。
   */
  snapT(t) {
    return this.i2t(Math.round(this.t2i(t)));
  }

  ctxHelpers() {
    const main = this.panes[0];
    return {
      t2x: (t) => this.timeScale.x(this.t2i(t)),
      p2y: (p) => main.scale.v2y(p),
      x2t: (x) => this.i2t(this.timeScale.indexAt(x)),
      y2p: (y) => main.scale.y2v(y),
    };
  }

  paneAt(y) {
    for (const p of this.panes) {
      if (y >= p.top && y <= p.top + p.height) return p;
    }
    return this.panes[0];
  }

  /** 主图与第一个副图之间的分隔线 y（没有副图返回 null），用于拖动调整高度 */
  mainDividerY() {
    const subs = this.panes.filter((p) => p.kind === 'sub');
    if (!subs.length) return null;
    return this.panes[0].top + this.panes[0].height;
  }

  hoverIndex() {
    if (this.hover && this.hover.index !== null) return clamp(Math.round(this.hover.index), 0, Math.max(0, this.viewCount - 1));
    return Math.max(0, this.viewCount - 1);
  }

  /* ------------------------------------------------------------ 渲染 */

  render() {
    const ctx = this.baseCtx;
    const t = this.theme;
    const { w, h, plotW, plotH } = this;
    if (!w || !h) return;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, w, h);

    const bars = this.bars;
    const count = this.viewCount;
    if (!count) {
      this._drawEmpty(ctx);
      return;
    }

    const { from, to } = this.timeScale.visibleRange();
    this._computeRanges(from, to, count);
    // 先定价格位数，后面所有绘制（含 overlay 的价签/图例）才会用同一套
    this._syncAxisDigits();

    // 网格
    this._drawGrid(ctx, from, to);

    // 各 pane 内容
    for (const pane of this.panes) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, pane.top, plotW, pane.height);
      ctx.clip();
      if (pane.kind === 'main') {
        this._drawBackdrops(ctx, pane);
        this._drawCandles(ctx, pane, from, to, count);
      } else {
        // 副图也要有底色带：Pine 的 bgcolor 在振荡类脚本里是常态（RSI 超买/超卖染色），
        // 之前只有主图调 _drawBackdrops，副图里的 vbands 会整条丢掉
        this._drawBackdrops(ctx, pane);
        this._drawZones(ctx, pane);
        this._drawGuides(ctx, pane);
      }
      this._drawSeries(ctx, pane, from, to, count);
      // 量分布画在最上层（半透明，和原指标一样覆盖在 K 线上）
      this._drawProfiles(ctx, pane, from, to, count);
      // 带 tag 的序列在线右端标一条说明：档位 / 量 / 距离
      if (pane.kind === 'main') this._drawSeriesTags(ctx, pane);
      // 策略买卖点压在 K 线之上：连线先画、标记后画
      if (pane.kind === 'main') this._drawStrategyMarks(ctx, pane);
      ctx.restore();
    }

    // 画线层（限主图）
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, this.panes[0].height);
    ctx.clip();
    this.drawings.render(ctx, t, this.pending ? {
      type: this.pending.type,
      pts: this.pending.pts,
      cursor: this.hover,
    } : null);
    ctx.restore();

    this._drawAxes(ctx);
    this._drawWatermark(ctx);
  }

  _drawEmpty(ctx) {
    const t = this.theme;
    ctx.fillStyle = t.muted;
    ctx.font = `13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.fillText('正在加载行情…', this.plotW / 2, this.plotH / 2);
    ctx.textAlign = 'left';
  }

  _computeRanges(from, to, count) {
    const bars = this.bars;
    for (const pane of this.panes) {
      if (pane.scale.auto === false) continue;
      let min = Infinity;
      let max = -Infinity;
      const upto = Math.min(to, count - 1);
      if (pane.kind === 'main') {
        for (let i = from; i <= upto; i += 1) {
          const b = bars[i];
          if (!b) continue;
          // 畸形影线/负价不参与价格值域（见 util.cleanWick），否则一根
          // l=68.47 的脏数据就能把对数轴下限从 416 拉到 56
          const w = cleanWick(b);
          if (!w) continue;
          if (w.l < min) min = w.l;
          if (w.h > max) max = w.h;
        }
      }
      for (const s of pane.series) {
        // 叠加在主图底部的量（VOL）有自己的量纲，不能参与价格刻度，否则 K 线被压成一条线
        if (s.overlay) continue;
        const lists = [];
        if (s.type === 'band') { lists.push(s.upper, s.lower); } else if (s.values) { lists.push(s.values); }
        for (const arr of lists) {
          if (!arr) continue;
          for (let i = from; i <= upto; i += 1) {
            const v = arr[i];
            if (v === null || v === undefined || !Number.isFinite(v)) continue;
            if (v < min) min = v;
            if (v > max) max = v;
          }
        }
      }
      // 值域**只按曲线算**：参考线/分区不参与撑开。
      // 价格没到定投线（1.2）时就不该把副图拉那么高 —— 那样曲线会被压成一条平线，
      // 上半截全是空白。落在视口外的参考线由 canvas 裁剪自然就不画了。
      // 正负都有意义的指标（Coinbase 溢价）：把值域撑到跨 0，零轴参考线才看得见
      if (pane.includeZero) { if (min > 0) min = 0; if (max < 0) max = 0; }
      if (pane.fixedScale) { [min, max] = pane.fixedScale; }
      if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 1; }
      pane.scale.fit(min, max, pane.kind === 'main' ? 0.08 : 0.14);
      // 模拟盘挂单线必须**常驻版面**：挂单价常常在 K 线视口之外（加仓单在下方、
      // 埋单在上方），自动取值域时把它们纳入，价格轴刻度才会覆盖挂单价。
      // 用户一旦手动缩放（auto=false）就不再强行撑开，改由绘制层把线贴到边缘，
      // 否则用户根本没法放大看局部 K 线。扩展只做一次、不累积。
      if (pane.kind === 'main' && pane.scale.auto && this.strategyFitOrders) {
        // 挂单线与 AI 关键点位都算「必须常驻版面」的价位：加仓单常在下方、
        // 止盈在上方，支撑/阻力也可能在视口外，不撑开就会被裁掉。
        // 但 AI 点位只在现价 ±35% 内才参与撑开：回测里一笔很久以前的成交会把
        // 止损/止盈画到几十个百分点外，强行纳入会把整段 K 线压成一条细带。
        const lastC = this.bars.length ? this.bars[this.bars.length - 1].c : NaN;
        const aiNear = (this.aiLevels || []).filter((l) => Number.isFinite(lastC)
          && Math.abs(l.price - lastC) / lastC <= 0.35);
        const lv = this.strategyOrders.concat(aiNear);
        for (const ln of lv) {
          if (!Number.isFinite(ln.price) || ln.price <= 0) continue;
          const pad = Math.max((pane.scale.max - pane.scale.min) * 0.04, ln.price * 0.0005);
          if (ln.price < pane.scale.min + pad) pane.scale.min = ln.price - pad;
          if (ln.price > pane.scale.max - pad) pane.scale.max = ln.price + pad;
          if (pane.scale.log && pane.scale.min <= 0) pane.scale.min = Math.max(pane.scale.max / 1000, 1e-9);
        }
      }
      // 值域非负的指标（ahr999 之类）：留白后也别跌破 0，否则坐标轴会出现「-0」
      if (pane.min0 && pane.scale.min < 0) pane.scale.min = 0;
    }
  }

  _drawGrid(ctx, from, to) {
    const t = this.theme;
    const { plotW, plotH } = this;
    ctx.save();
    ctx.strokeStyle = t.grid;
    ctx.lineWidth = 1;

    // 纵向（时间）
    for (const i of this._timeTicks(from, to, ctx)) {
      const x = Math.round(this.timeScale.x(i)) + 0.5;
      if (x < 0 || x > plotW) continue;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
    }

    // 横向（价格）
    for (const pane of this.panes) {
      for (const v of this._priceTicks(pane)) {
        const y = Math.round(pane.scale.v2y(v)) + 0.5;
        if (y < pane.top || y > pane.top + pane.height) continue;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /**
   * 价格刻度：线性/对数统一走模块级 priceTicks（TradingView 口径）。
   * 不再有 NICE 尾数吸附、log 等分补档、间距倍率硬标准这些自造逻辑。
   */
  _priceTicks(pane) {
    return priceTicks(pane.scale, pane.height, {
      format: pane.format, macroUnit: pane.macroUnit, digits: pane.digits,
    });
  }

  /** 兼容旧调用点（单测会用 call(null, pane) 当纯函数调），不依赖 this */
  _logTicks(pane) {
    return priceTicks(pane.scale, pane.height, {
      format: pane.format, macroUnit: pane.macroUnit, digits: pane.digits,
    });
  }

  /**
   * 未来时间表：逐根调用 nextSessionTime 往后推，股票会自动跳过收盘后 / 午休 / 周末。
   * 预生成 FUTURE_BARS 根并缓存，按需扩展；渲染时按可见宽度取用，不会一次画 256 个标签。
   */
  _futureTimes(nNeed = 1) {
    const bars = this.bars;
    const last = bars.length ? bars[bars.length - 1].t : 0;
    const key = `${this.symbol}|${this.interval}|${last}`;
    const want = Math.max(FUTURE_BARS, nNeed);
    const hit = this._futureCache && this._futureCache.key === key ? this._futureCache.times : null;
    // 命中就直接复用：render 每帧会调很多次，别每次复制 256 根再重建缓存对象
    if (hit && hit.length >= want) return hit;
    const times = hit ? hit.slice() : [];
    let t = times.length ? times[times.length - 1] : last;
    while (times.length < want) {
      t = nextSessionTime(t, this.interval, this.symbol);
      times.push(t);
    }
    this._futureCache = { key, times };
    return times;
  }

  /** 未来留白区（i >= bars.length）没有 K 线，从时间表取对应根的时刻 */
  futureTimeAt(i) {
    if (!this.bars.length || i < this.bars.length) return NaN;
    const n = i - (this.bars.length - 1);
    return n >= 1 ? (this._futureTimes(n)[n - 1] ?? NaN) : NaN;
  }

  /**
   * 时间刻度：TradingView TickMarks 口径 —— 每个索引按「跨过的最大日历边界」打权重，
   * 按权重从高到低分层加入，只保留与左右已选刻度索引间距 ≥ minGap 的点。
   * 未来留白索引同样参与（时间由 futureTimeAt 按交易时段推算），所以历史与未来
   * 用的是同一套日历规则，不是固定 step 网格 + 单独补一个「日期标记」。
   */
  _timeTicks(from, to, ctx) {
    const S = this.timeScale.barSpacing;
    const bars = this.bars;
    const lastIdx = bars.length - 1;
    const futureTo = Math.min(
      Math.max(to, Math.ceil(this.timeScale.indexAt(this.plotW))),
      bars.length + FUTURE_BARS,
    );
    const minGap = Math.max(1, Math.round(92 / S));

    const marks = [];
    let prevT = null;
    for (let i = Math.max(0, from); i <= futureTo; i += 1) {
      const t = i <= lastIdx ? (bars[i] && bars[i].t) : this.futureTimeAt(i);
      if (!Number.isFinite(t)) continue;
      marks.push({ i, t, weight: prevT === null ? TIME_WEIGHT.NONE : timeWeightOf(t, prevT) });
      prevT = t;
    }

    const byWeight = new Map();
    for (const m of marks) {
      if (!byWeight.has(m.weight)) byWeight.set(m.weight, []);
      byWeight.get(m.weight).push(m);
    }
    let chosen = [];
    for (const w of [...byWeight.keys()].sort((a, b) => b - a)) {
      const merged = [];
      let ci = 0;
      for (const m of byWeight.get(w)) {
        while (ci < chosen.length && chosen[ci].i < m.i) merged.push(chosen[ci++]);
        const left = merged.length ? merged[merged.length - 1].i : -Infinity;
        const right = ci < chosen.length ? chosen[ci].i : Infinity;
        if (m.i - left >= minGap && right - m.i >= minGap) merged.push(m);
      }
      while (ci < chosen.length) merged.push(chosen[ci++]);
      chosen = merged;
    }

    this._timeWeights = new Map(chosen.map((m) => [m.i, m.weight]));
    // 最后仍按真实文字宽度做一次避让，防止日历边界刚好挤在一起
    return this._thinTimeTicks(chosen.map((m) => m.i), ctx);
  }

  /** 时间轴标签文字：绘制与避让测量共用同一份；格式随日历权重变化 */
  timeLabel(i) {
    const b = this.bars[i];
    const t = b ? b.t : this.futureTimeAt(i);
    if (!Number.isFinite(t)) return '';
    const w = this._timeWeights && this._timeWeights.get(i);
    return w === undefined ? fmtAxisTime(t, this.interval) : fmtTimeTick(t, w);
  }

  /**
   * 时间标签占位：避让测量与实际绘制共用，保证两处算的是同一个盒子。
   * 未来刻度默认与历史一样居中；只有居中会被右边缘裁掉时才右对齐贴边
   * （文字、字体、颜色都不变，只是位置让一点，避免露出半截「11/20 0」）。
   */
  _timeLabelBox(i, w) {
    const x = this.timeScale.x(i);
    const half = w / 2 + 4;
    const future = i >= this.bars.length;
    if (!future || x + half <= this.plotW - 2) {
      return { left: x - half, right: x + half, align: 'center', drawX: x };
    }
    const right = this.plotW - 6;
    return { left: right - w - 4, right, align: 'right', drawX: right };
  }

  /**
   * 时间标签避让：按**真实文字宽度**把会叠在一起的刻度剔掉。
   *
   * 只按「92px 一根」算步长是不够的：日历对齐（周末/节假日缺 bar）、1M 周期的
   * 时间戳不是 bar 间隔的整数倍，都会让实际落点比 92px 密；缩到很远时尤其明显，
   * 底部就出现「11/01 08:0011/01 20:00」这种粘在一起的标签。
   */
  _thinTimeTicks(list, ctx) {
    if (list.length < 2) return list;
    // 没有画布上下文（单测 / 外部调用）时按字符数估宽：ASCII 约 6px、中文约 11px
    if (ctx) {
      ctx.save();
      ctx.font = `11px ${FONT}`;
    }
    const textW = (i) => {
      const s = this.timeLabel(i);
      if (ctx) return ctx.measureText(s).width;
      let w = 0;
      for (const ch of s) w += ch.charCodeAt(0) > 255 ? 11 : 6;
      return w;
    };
    const out = [];
    let lastRight = -Infinity;
    for (const i of list) {
      // 未来留白的索引没有 bar，但 timeLabel 会按周期推算出时间，不能跳过
      const label = this.timeLabel(i);
      if (!label) continue;
      const box = this._timeLabelBox(i, textW(i));
      if (box.left < 2 || box.right > this.plotW - 2 || box.left < lastRight) continue;
      out.push(i);
      lastRight = box.right;
    }
    if (ctx) ctx.restore();
    return out;
  }

  intervalSeconds() {
    // 1w / 1M 以前漏在这里 -> 默认 3600，于是 stepSec 只有几小时，
    // 而周线/月线的时间戳都是它的整数倍，「对齐」分支会把**每一根**都选中，
    // 底部时间标签就整排叠在一起（缩得越远越明显）。
    const map = {
      '1m': 60, '5m': 300, '15m': 900, '30m': 1800,
      '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800, '1M': 2592000,
      '1Q': 7776000,   // 季度：经济数据 K 线用
    };
    return map[this.interval] || 3600;
  }

  /** 主图底层色带（推演周期底色等）：画在 K 线之下，不挡价格 */
  _drawBackdrops(ctx, pane) {
    const ts = this.timeScale;
    const bw = Math.max(1, Math.round(ts.barWidth()));
    for (const s of pane.series) {
      if (s.type !== 'vbands') continue;
      for (const b of (s.bands || [])) {
        const x = ts.x(this.t2i(b.t));
        if (x < -bw || x > this.plotW + bw) continue;
        ctx.fillStyle = hexA(b.color || '#888888', b.alpha == null ? 0.08 : b.alpha);
        ctx.fillRect(Math.round(x - bw / 2), pane.top, bw, pane.height);
      }
    }
  }

  _drawCandles(ctx, pane, from, to, count) {
    const bars = this.bars;
    const scale = pane.scale;
    const ts = this.timeScale;
    const c = this.colors;
    const bw = ts.barWidth();
    const upto = Math.min(to, count - 1);
    // 指标可提供逐根 K 线颜色（TWO 的 K线变色）
    const bc = (pane.series || []).find((s) => s.type === 'barcolor' && Array.isArray(s.colors));

    if (ts.barSpacing < 2.4) {
      ctx.beginPath();
      let started = false;
      for (let i = from; i <= upto; i += 1) {
        const b = bars[i];
        if (!b) continue;
        const x = ts.x(i);
        const y = scale.v2y(b.c);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = c.up;
      ctx.lineWidth = 1;
      ctx.stroke();
      return;
    }

    for (let i = from; i <= upto; i += 1) {
      const b = bars[i];
      if (!b) continue;
      const w = cleanWick(b);
      if (!w) continue;              // 整根脏数据（负价 / 非有限）不画
      const x = ts.x(i);
      if (x < -bw - 2 || x > this.plotW + bw + 2) continue;
      const up = b.c >= b.o;
      let col = up ? c.up : c.down;
      if (bc && bc.colors[i]) col = bc.colors[i];
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1;

      const cx = Math.round(x) + 0.5;
      const yH = scale.v2y(w.h);
      const yL = scale.v2y(w.l);
      const yO = scale.v2y(b.o);
      const yC = scale.v2y(b.c);

      ctx.beginPath();
      ctx.moveTo(cx, yH);
      ctx.lineTo(cx, yL);
      ctx.stroke();

      const top = Math.min(yO, yC);
      const bh = Math.max(1, Math.abs(yC - yO));
      const bodyW = Math.max(1, Math.round(bw));
      ctx.fillRect(Math.round(x - bodyW / 2), Math.round(top), bodyW, Math.round(bh));
    }
  }

  _drawSeries(ctx, pane, from, to, count) {
    const bars = this.bars;
    const ts = this.timeScale;
    const upto = Math.min(to, count - 1);
    const c = this.colors;

    // 叠加在主图底部的量（VOL）：自己一套量纲，从 pane 底部往上画，不参与价格刻度。
    // overlay 的值 = 占主图高度的比例。同一个 pane 里的叠加序列共用一个 max，
    // 这样成交量柱和它的均量线才对得上。
    let ovMax = 0;
    let ovRatio = 0;
    for (const s of pane.series) {
      if (!s.overlay || !Array.isArray(s.values)) continue;
      ovRatio = Math.max(ovRatio, s.overlay);
      for (let i = from; i <= upto; i += 1) {
        const v = s.values[i];
        if (Number.isFinite(v) && v > ovMax) ovMax = v;
      }
    }
    const ovBase = pane.top + pane.height;
    const ovH = pane.height * ovRatio;
    /** 值 → y：叠加序列走底部区域自己的量纲，其余用价格刻度 */
    const yOf = (s, v) => (s.overlay ? ovBase - (ovMax > 0 ? (v / ovMax) * ovH : 0) : pane.scale.v2y(v));

    for (const s of pane.series) {
      // 成交量分布是价格水平方向的柱状图，单独由 _drawProfiles 画，这里跳过
      if (s.type === 'profile') continue;
      // 逐根 K 线颜色由 _drawCandles 直接使用
      if (s.type === 'barcolor') continue;
      // 推演底色由 _drawBackdrops 画在 K 线下层
      if (s.type === 'vbands') continue;

      if (s.type === 'points') {
        for (const pt of (s.points || [])) {
          const x = ts.x(this.t2i(pt.t));
          const y = pane.scale.v2y(pt.p);
          if (x < -8 || x > this.plotW + 8) continue;
          ctx.beginPath();
          ctx.arc(x, y, pt.r || 3, 0, Math.PI * 2);
          // 带 dir 的标记（SMC 突破点）跟随涨跌配色，别和 K 线的涨红跌绿反着来
          ctx.fillStyle = pt.dir != null
            ? (pt.dir === 1 ? this.colors.up : this.colors.down)
            : (pt.color || s.color || '#ffcc00');
          ctx.fill();
        }
        continue;
      }

      if (s.type === 'labels') {
        ctx.save();
        ctx.font = `10px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const it of (s.items || [])) {
          const x = ts.x(this.t2i(it.t));
          const y = pane.scale.v2y(it.p);
          if (x < -50 || x > this.plotW + 50) continue;
          const txt = String(it.text);
          const tw = ctx.measureText(txt).width + 10;
          const th = 15;
          const bx = clamp(x - tw / 2, 0, Math.max(0, this.plotW - tw));
          const by = it.above ? y - th - 7 : y + 7;
          ctx.fillStyle = it.bg || '#ffe25a';
          if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, by, tw, th, 3); ctx.fill(); }
          else ctx.fillRect(bx, by, tw, th);
          ctx.fillStyle = it.fg || '#16181d';
          ctx.fillText(txt, bx + tw / 2, by + th / 2);
        }
        ctx.restore();
        continue;
      }

      if (s.type === 'vline') {
        const alpha = s.alpha == null ? 0.4 : s.alpha;
        const bw = Math.max(1, Math.round(ts.barWidth())); // 与 K 线实体同宽
        for (const ln of (s.lines || [])) {
          const x = ts.x(this.t2i(ln.t));
          if (x < -bw || x > this.plotW + bw) continue;
          ctx.fillStyle = hexA(ln.color || s.color || '#888888', alpha);
          ctx.fillRect(Math.round(x - bw / 2), pane.top, bw, pane.height);
        }
        continue;
      }

      if (s.type === 'gaps') {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = hexA(s.color || '#8b5cf6', 0.75);
        for (const g of (s.segs || [])) {
          const x1 = ts.x(this.t2i(g.t1));
          const x2 = ts.x(this.t2i(g.t2));
          if (x2 < -4 || x1 > this.plotW + 4) continue;
          const y = Math.round(pane.scale.v2y(g.p)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(Math.max(-4, x1), y);
          ctx.lineTo(Math.min(this.plotW + 4, x2), y);
          ctx.stroke();
        }
        ctx.restore();
        continue;
      }

      /* SMC 区间盒子（FVG / 订单块 / 时段高低）：从事件那根向右延伸到缓解点或
       * 最新一根，上下边界是价格。i1/i2 直接是 bars 下标（不走 t2i 二分），
       * 盒子价位落在视口外时由 pane 的 clip 自然裁掉，不参与价格值域。 */
      if (s.type === 'zones') {
        ctx.save();
        ctx.font = `10px ${FONT}`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        for (const z of (s.items || [])) {
          const x1 = ts.x(z.i1);
          const x2 = ts.x(z.i2);
          if (x2 < -4 || x1 > this.plotW + 4) continue;
          const yTop = pane.scale.v2y(z.p1);
          const yBot = pane.scale.v2y(z.p2);
          const top = Math.min(yTop, yBot);
          const h = Math.max(1, Math.abs(yBot - yTop));
          const xa = Math.max(-4, x1);
          const xb = Math.min(this.plotW + 4, x2);
          const w = Math.max(1, xb - xa);
          const col = z.dir != null
            ? (z.dir === 1 ? this.colors.up : this.colors.down)
            : (z.color || s.color || '#8b5cf6');
          ctx.fillStyle = hexA(col, z.alpha == null ? 0.12 : z.alpha);
          ctx.fillRect(xa, top, w, h);
          ctx.setLineDash(z.dash || [3, 3]);
          ctx.lineWidth = 1;
          ctx.strokeStyle = hexA(col, 0.7);
          ctx.beginPath();
          ctx.moveTo(xa, Math.round(yTop) + 0.5); ctx.lineTo(xb, Math.round(yTop) + 0.5);
          ctx.moveTo(xa, Math.round(yBot) + 0.5); ctx.lineTo(xb, Math.round(yBot) + 0.5);
          ctx.stroke();
          ctx.setLineDash([]);
          if (z.label && w > 30 && h > 12) {
            ctx.fillStyle = hexA(col, 0.95);
            ctx.fillText(String(z.label), xa + 4, top + 7);
          }
        }
        ctx.restore();
        continue;
      }

      /* SMC 结构水平线（BOS / CHOCH / 流动性池）：一条横线 + 端点胶囊标签。
       * 只画虚线不画三角形标记，与策略买卖点的图上口径保持一致。 */
      if (s.type === 'levels') {
        ctx.save();
        ctx.font = `10px ${FONT}`;
        ctx.textBaseline = 'middle';
        for (const ln of (s.items || [])) {
          const x1 = ts.x(ln.i1);
          const x2 = ts.x(ln.i2);
          if (x2 < -4 || x1 > this.plotW + 4) continue;
          const y = Math.round(pane.scale.v2y(ln.p)) + 0.5;
          const xa = Math.max(-4, x1);
          const xb = Math.min(this.plotW + 4, x2);
          const col = ln.dir != null
            ? (ln.dir === 1 ? this.colors.up : this.colors.down)
            : (ln.color || s.color || '#8b5cf6');
          ctx.setLineDash(ln.dash || [4, 3]);
          ctx.lineWidth = ln.width || 1.2;
          ctx.strokeStyle = hexA(col, ln.alpha == null ? 0.85 : ln.alpha);
          ctx.beginPath(); ctx.moveTo(xa, y); ctx.lineTo(xb, y); ctx.stroke();
          ctx.setLineDash([]);
          if (!ln.label) continue;
          const txt = String(ln.label);
          const tw = ctx.measureText(txt).width + 10;
          const th = 14;
          const bx = ln.labelSide === 'left'
            ? Math.max(0, xa)
            : Math.min(this.plotW - tw, xb - tw);
          if (bx < 0 || bx + tw > this.plotW) continue;
          const by = ln.labelAbove === false ? y + 2 : y - th - 2;
          ctx.fillStyle = hexA(col, 0.9);
          if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, by, tw, th, 3); ctx.fill(); }
          else ctx.fillRect(bx, by, tw, th);
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.fillText(txt, bx + tw / 2, by + th / 2);
        }
        ctx.restore();
        continue;
      }

      if (s.type === 'band') {
        const { upper, lower } = s;
        ctx.beginPath();
        let started = false;
        for (let i = from; i <= upto; i += 1) {
          const v = upper[i];
          if (v === null || !Number.isFinite(v)) continue;
          const x = ts.x(i);
          const y = pane.scale.v2y(v);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        for (let i = upto; i >= from; i -= 1) {
          const v = lower[i];
          if (v === null || !Number.isFinite(v)) continue;
          ctx.lineTo(ts.x(i), pane.scale.v2y(v));
        }
        if (started) {
          ctx.closePath();
          ctx.fillStyle = hexA(s.color, s.alpha || 0.06);
          ctx.fill();
        }
        continue;
      }

      if (s.type === 'hist') {
        // barRatio=1 时柱子首尾相接，可以当连续色带用（市场宽度就是这么画的）；
        // base 指定柱子的起始值，用来把副图切成多条横带
        const spacing = Math.abs(ts.x(1) - ts.x(0)) || 1;
        const ratio = s.barRatio != null ? s.barRatio : 0.72;
        // ratio>=1 时多画 1px，把取整产生的缝隙补上，色带才是连续的
        const bw = Math.max(1, Math.round(spacing * ratio)) + (ratio >= 1 ? 1 : 0);
        const baseV = s.base != null ? s.base : 0;
        for (let i = from; i <= upto; i += 1) {
          const v = s.values[i];
          if (v === null || !Number.isFinite(v)) continue;
          let col = s.color;
          let custom = false;
          if (s.colors && s.colors[i]) { col = s.colors[i]; custom = true; }
          else if (s.colorByBar) col = (bars[i].c >= bars[i].o ? c.up : c.down);
          else if (s.colorBySign) col = v >= 0 ? c.up : c.down;
          // 自定义颜色（市场宽度的红绿渐变）自带 alpha，不能再套透明度；
          // 其余按 s.alpha 走，默认 0.85（成交量叠加要让位给 K 线，会传更低的透明度）
          ctx.fillStyle = custom ? col : hexA(col, s.alpha == null ? 0.85 : s.alpha);
          if (s.overlay) {
            // 主图底部叠加：从底边往上，高度按「当前最大值」归一
            const h = ovMax > 0 ? Math.max(1, (v / ovMax) * ovH) : 0;
            if (h <= 0) continue;
            ctx.fillRect(Math.round(ts.x(i) - bw / 2), Math.round(ovBase - h), bw, Math.round(h));
            continue;
          }
          const y0 = pane.scale.v2y(baseV);
          const y1 = pane.scale.v2y(baseV + v);
          ctx.fillRect(Math.round(ts.x(i) - bw / 2), Math.round(Math.min(y0, y1)), bw, Math.max(1, Math.abs(y1 - y0)));
        }
        continue;
      }

      // line
      ctx.beginPath();
      let started = false;
      for (let i = from; i <= upto; i += 1) {
        const v = s.values[i];
        if (v === null || v === undefined || !Number.isFinite(v)) { started = false; continue; }
        const x = ts.x(i);
        const y = yOf(s, v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = s.alpha == null ? s.color : hexA(s.color, s.alpha);
      ctx.lineWidth = s.width || 1.5;
      ctx.setLineDash(s.dash || []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  /**
   * 给「带 tag 的水平线」在右端画一条说明（最大痛点用：时间档 / 量 / 距离）。
   * tag 由指标自己给，画法统一放这里，免得每个指标各写一套。
   * 相邻标签按 12px 递推错开，避免两条线价格很近时叠在一起。
   */
  _drawSeriesTags(ctx, pane) {
    const items = [];
    for (const c of (pane.items || [])) {
      for (const s of c.series) {
        if (!s.tag || !Array.isArray(s.values)) continue;
        const v = s.values[s.values.length - 1];
        if (!Number.isFinite(v)) continue;
        items.push({ tag: s.tag, color: s.color, y: pane.scale.v2y(v) });
      }
    }
    if (!items.length) return;

    items.sort((a, b) => a.y - b.y);
    const t = this.theme || {};
    ctx.save();
    ctx.font = `10.5px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    let lastY = -1e9;
    for (const it of items) {
      const lo = pane.top + 10;
      const hi = pane.top + pane.height - 10;
      // 错开 16px：标签高度 15px，小于这个值会互相压住
      const y = Math.max(lo, Math.min(hi, Math.max(it.y, lastY + 16)));
      lastY = y;
      const tw = ctx.measureText(it.tag).width;
      const bx = this.plotW - tw - 11;
      // 浅底 + 同色描边 + 同色文字：明暗主题下都读得清，又保留多空配色
      ctx.fillStyle = hexA(t.bg || '#ffffff', 0.94);
      ctx.fillRect(bx, y - 7.5, tw + 9, 15);
      ctx.strokeStyle = hexA(it.color, 0.55);
      ctx.lineWidth = 0.5;
      ctx.strokeRect(bx + 0.25, y - 7.25, tw + 8.5, 14.5);
      ctx.fillStyle = it.color;
      ctx.fillText(it.tag, this.plotW - 6, y);
    }
    ctx.restore();
  }

  /** 画出主图里的所有「成交量分布」指标（背景层，先于 K 线） */
  _drawProfiles(ctx, pane, from, to, count) {
    for (const c of (pane.items || [])) {
      for (const s of c.series) {
        if (s.type === 'profile') this._drawVolumeProfile(ctx, pane, from, to, count, s);
      }
    }
  }




  /**
   * 可视区间成交量分布（VRVP）—— 对齐 TradingView「EM Visible Range Volume Profile」。
   * 把可见 K 线按价格切成 rows 个格（Rows[k]..Rows[k+1]），横向柱长∝该格成交量。
   * 每根 K 线的量按它 high-low 覆盖到的格数均摊；买卖分色（delta）时按「收盘价在
   * 当根 K 线区间中的位置」拆成买量/卖量；分色后由参数 align 决定画法：
   * 靠左（默认）每行从左侧起「卖蓝→买绿」连成两段，轮廓与关闭分色时一致；
   * 居中则以 widthPx/2 为轴左右镜像（买绿向右、卖蓝向左）。
   * 支持报价币计量（quote）、对数刻度（log）、HTF 分桶（每段一个 profile）与 ISO 隔离。
   * 原脚本不画 POC / 价值区，这里同样不画。
   */
  _drawVolumeProfile(ctx, pane, from, to, count, s) {
    const bars = this.bars;
    const upto = Math.min(to, count - 1);
    if (upto < from) return;
    const p = s.params || {};
    const rows = Math.round(clamp(p.rows == null ? 120 : p.rows, 50, 250));
    const amp = clamp(p.width == null ? 70 : p.width, 30, 100) / 100;   // 宽度占可见区的比例
    const deltaMode = Number(p.delta) === 1;
    // 对齐只对分色生效（不分色时本来就只有「从左边起」一种画法）：
    //   0 = 靠左：每行从绘图区左缘向右连成「卖蓝→买绿」两段
    //   1 = 居中：以 widthPx/2 为轴左右镜像（买绿向右、卖蓝向左）
    const alignCenter = deltaMode && Number(p.align) === 1;
    const quoteMode = Number(p.quote) === 1;
    const wantLog = Number(p.log) === 1;
    // 老配置里没有 poc 这个键，缺省按「开」处理
    const showPoc = p.poc == null ? true : Number(p.poc) === 1;
    const htfOnParam = Number(p.htf) === 1;
    const htfIdx = Number(p.htfTf) || 0;
    const iso = Number(p.htfIso) === 1;

    const vis = [];
    for (let i = from; i <= upto; i += 1) {
      const b = bars[i];
      if (b) vis.push(b);
    }
    if (!vis.length) return;

    // 价格网格与成交量摊派都在 vprofile.js 里（纯函数，可单测）：
    // 可见区间的 [min(low), max(high)] 切成 rows 格，每根 bar 的量均摊到它覆盖的格。
    const grid = buildGrid(vis, { rows, log: wantLog });
    if (!grid) return;
    const rowPrice = grid.priceAt;
    const accumulate = (list) => accumulateProfile(list, grid, { quote: quoteMode, delta: deltaMode });
    const mxTotal = (acc) => {
      let m = 0;
      for (let k = 0; k < rows; k += 1) if (acc.total[k] > m) m = acc.total[k];
      return m;
    };
    // 柱长口径随对齐方式变：靠左按「该行买+卖」的最大值缩放（acc.mx 是单侧最大值，
    // 拿来画两段会让最长一行只有半宽）；居中镜像沿用单侧最大值，两边各占 widthPx/2。
    const mxOf = (acc) => (!deltaMode || alignCenter ? acc.mx : mxTotal(acc));

    const plotW = this.plotW;
    const bs = Math.max(2, this.timeScale.barSpacing);

    // 柱子默认从 x0 起向右延伸（贴左边缘）；「居中」时改回以 axis 为轴左右镜像。
    const paint = (x0, widthPx, acc, maxOverride, axis) => {
      const mx = maxOverride || mxOf(acc);
      if (!(mx > 0)) return;
      for (let k = 0; k < rows; k += 1) {
        const yA = pane.scale.v2y(rowPrice(k + 1));
        const yB = pane.scale.v2y(rowPrice(k));
        const yTop = Math.min(yA, yB);
        const hh = Math.max(0.5, Math.abs(yB - yA) - 0.5);
        if (deltaMode) {
          const lb = (widthPx * acc.buy[k]) / mx;
          const ls = (widthPx * acc.sell[k]) / mx;
          if (alignCenter) {
            if (lb > 0.3) { ctx.fillStyle = 'rgba(159,241,89,0.55)'; ctx.fillRect(axis, yTop, lb, hh); }
            if (ls > 0.3) { ctx.fillStyle = 'rgba(20,157,255,0.55)'; ctx.fillRect(axis - ls, yTop, ls, hh); }
          } else {
            if (ls > 0.3) { ctx.fillStyle = 'rgba(20,157,255,0.55)'; ctx.fillRect(x0, yTop, ls, hh); }
            if (lb > 0.3) { ctx.fillStyle = 'rgba(159,241,89,0.55)'; ctx.fillRect(x0 + ls, yTop, lb, hh); }
          }
        } else {
          const w = (widthPx * acc.total[k]) / mx;
          if (w <= 0.3) continue;
          ctx.fillStyle = 'rgba(171,190,213,0.55)';
          ctx.fillRect(x0, yTop, w, hh);
        }
      }
    };

    // HTF：是否真正生效（周期必须大于图周期）
    const span = htfOnParam ? htfSpan(htfIdx, this.interval) : null;
    const intervalSec = this.intervalSeconds();
    const htfActive = htfOnParam && (span === 'month' || span > intervalSec);

    if (!htfActive) {
      // 宽度就是参数里的百分比（30~100 占可见区），别再按可见根数缩放 ——
      // 那是自造的公式，和原版对不上，而且用户调参数时手感是错的。
      const widthPx = Math.max(8, plotW * amp);
      const acc = accumulate(vis);
      // 价值区底色要垫在柱子下面，POC / 边界线压在柱子上面
      const marks = showPoc ? this._profileMarks(pane, grid, acc) : null;
      if (marks) this._drawProfileBand(ctx, marks, 0, widthPx);
      // 靠左：整块占满 0..widthPx；居中：镜像两半各占 widthPx/2，轴线落在中点。
      if (alignCenter) paint(0, widthPx * 0.5, acc, 0, widthPx * 0.5);
      else paint(0, widthPx, acc, 0, 0);
      if (marks) {
        this._drawProfileLines(ctx, marks, 0, widthPx);
        // 存给图例用（图例在 overlay 层画，晚于这里）
        s.pocPrice = marks.pocPrice;
        s.vaLo = marks.vaLo;
        s.vaHi = marks.vaHi;
      }
      return;
    }

    // HTF 开启：按 HTF 周期把可见 K 线分桶，每桶一个 profile（价格格仍用全局网格）
    const keyOf = span === 'month'
      ? (t) => { const d = new Date(t * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }
      : (t) => Math.floor(t / span);
    const buckets = new Map();
    for (const b of vis) {
      const key = keyOf(b.t);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(b);
    }
    const accs = [];
    let globalMx = 0;
    for (const list of buckets.values()) {
      const acc = accumulate(list);
      accs.push({ list, acc });
      if (mxOf(acc) > globalMx) globalMx = mxOf(acc);
    }
    for (const { list, acc } of accs) {
      if (!list.length) continue;
      const firstT = list[0].t;
      const lastT = list[list.length - 1].t;
      const xa = this.timeScale.x(this.t2i(firstT)) - bs * 0.5;
      const xb = this.timeScale.x(this.t2i(lastT)) + bs * 0.5;
      const spanPx = Math.max(4, xb - xa);
      const mx = iso ? 0 : globalMx;
      const marks = showPoc ? this._profileMarks(pane, grid, acc) : null;
      // 居中时每桶以自身中心为轴、宽度收一半；靠左时从桶左缘向右铺满 amp 比例。
      const half = spanPx * 0.5 * amp;
      const mid = (xa + xb) / 2;
      const bx0 = alignCenter ? mid - half : xa;
      const bx1 = alignCenter ? mid + half : xa + spanPx * amp;
      if (marks) this._drawProfileBand(ctx, marks, bx0, bx1);
      if (alignCenter) paint(0, half, acc, mx, mid);
      else paint(xa, spanPx * amp, acc, mx, 0);
      if (marks) this._drawProfileLines(ctx, marks, bx0, bx1);
    }
  }

  /**
   * 算 POC（成交量最大的价位）和价值区（默认 70%）在屏幕上的 y 坐标。
   * 返回 null 表示没有有效成交量，调用方直接跳过。
   */
  _profileMarks(pane, grid, acc) {
    const poc = pointOfControl(acc);
    if (!poc) return null;
    const va = valueArea(acc, grid, 0.7);
    const sc = pane.scale;
    // 格的「屏幕中点」用两端 y 取平均 —— log 刻度下不能拿价格算术中点再映射
    const yOfRow = (k) => (sc.v2y(grid.priceAt(k)) + sc.v2y(grid.priceAt(k + 1))) / 2;
    const lo = grid.priceAt(poc.row);
    const hi = grid.priceAt(poc.row + 1);
    return {
      yPoc: yOfRow(poc.row),
      yHi: sc.v2y(grid.priceAt((va ? va.hiRow : poc.row) + 1)),
      yLo: sc.v2y(grid.priceAt(va ? va.loRow : poc.row)),
      pocPrice: (lo + hi) / 2,
      vaLo: va ? va.lo : null,
      vaHi: va ? va.hi : null,
      share: va ? va.share : null,
    };
  }

  /** 价值区的淡色底，垫在柱子下面 */
  _drawProfileBand(ctx, marks, x0, x1) {
    const yTop = Math.min(marks.yHi, marks.yLo);
    const h = Math.abs(marks.yLo - marks.yHi);
    if (!(h >= 1) || !(x1 > x0)) return;
    ctx.save();
    // 很淡：柱子本身就是半透明的灰蓝，底色再重一点整片就糊成一块了
    ctx.fillStyle = hexA('#2962ff', 0.035);
    ctx.fillRect(x0, yTop, x1 - x0, h);
    ctx.restore();
  }

  /** POC 实线 + 价值区上下边界虚线，压在柱子上 */
  _drawProfileLines(ctx, marks, x0, x1) {
    if (!(x1 > x0)) return;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = hexA('#2962ff', 0.40);
    ctx.lineWidth = 1;
    for (const y of [marks.yHi, marks.yLo]) {
      const yy = Math.round(y) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x0, yy);
      ctx.lineTo(x1, yy);
      ctx.stroke();
    }
    // POC 用暖色：柱子和价值区都是冷色，暖色才能一眼挑出来
    ctx.setLineDash([]);
    ctx.strokeStyle = hexA('#f59e0b', 0.85);
    ctx.lineWidth = 1.4;
    const yp = Math.round(marks.yPoc) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x0, yp);
    ctx.lineTo(x1, yp);
    ctx.stroke();
    ctx.restore();
  }

  /** 指标自带的分区底色（ahr999 的抄底/定投/高估三档），垫在曲线下面 */
  _drawZones(ctx, pane) {
    const zones = pane.zones;
    if (!Array.isArray(zones) || !zones.length) return;
    const top = pane.top;
    const bottom = pane.top + pane.height;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, this.plotW, pane.height);
    ctx.clip();
    for (const z of zones) {
      const yTo = Number.isFinite(z.to) ? pane.scale.v2y(z.to) : top;
      const yFrom = Number.isFinite(z.from) ? pane.scale.v2y(z.from) : bottom;
      const y0 = Math.max(top, Math.min(bottom, yTo));
      const y1 = Math.max(top, Math.min(bottom, yFrom));
      if (!(y1 > y0)) continue;
      ctx.fillStyle = hexA(z.color, 0.10);
      ctx.fillRect(0, y0, this.plotW, y1 - y0);
    }
    ctx.restore();
  }

  _drawGuides(ctx, pane) {
    if (!pane.guides || !pane.guides.length) return;
    const t = this.theme;
    const labels = pane.guideLabels || [];
    ctx.save();
    for (let i = 0; i < pane.guides.length; i += 1) {
      const g = pane.guides[i];
      const y = Math.round(pane.scale.v2y(g)) + 0.5;
      // 值域外的档位线直接不画（价格没到定投线时就别显示它）
      if (y < pane.top - 1 || y > pane.top + pane.height + 1) continue;
      // 正负指标的 0 轴（Coinbase 溢价）：画成实线并提亮。
      // 和其它参考线一样是淡虚线的话，正负分界根本看不出来 —— 溢价指标全靠这条线判方向。
      if (pane.includeZero && g === 0) {
        ctx.strokeStyle = hexA(t.axisText, 0.8);
        ctx.setLineDash([]);
        ctx.lineWidth = 1.4;
      } else {
        ctx.strokeStyle = hexA(t.muted, 0.45);
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
      }
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.plotW, y);
      ctx.stroke();

      // 档位名（抄底线 / 定投线…）贴在线的左上角
      const txt = labels[i];
      if (txt) {
        ctx.save();
        ctx.setLineDash([]);
        ctx.font = `9px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = hexA(t.muted, 0.95);
        // 贴右边写：左上角是图例胶囊的地盘，档位名放左边会被胶囊压住
        ctx.textAlign = 'right';
        if (y - 12 < pane.top) {
          // 线贴着上边框时，字改到线下面，别被裁掉
          ctx.textBaseline = 'top';
          ctx.fillText(txt, this.plotW - 6, y + 2);
        } else {
          ctx.fillText(txt, this.plotW - 6, y - 2);
        }
        ctx.restore();
      }
    }
    ctx.restore();
  }

  /**
   * 策略买点/卖点预览（base 层主图）。
   * 蓝色 ▲ 买入（数字＝补仓层号），橙色 ▼ 止盈/离场（数字＝该轮收益率）。
   * 同轮先画各层买入价 / 均价 / 止盈价的水平虚线，直观看出「越跌越补 → 反弹到均价上方离场」。
   * 坐标一律走 timeScale.x(i) / pane.scale.v2y(price)，与 K 线共用同一套变换。
   */
  _drawStrategyMarks(ctx, pane) {
    // 每次重绘先清空自检记录（包括策略被关掉 / 无成交的提前 return 分支）
    this._strategyMarkDraws = [];
    this._strategyPriceLines = [];
    const res = this.strategy;
    if (!res || this.strategyVisible === false) return;
    const marks = res.marks;
    if (!Array.isArray(marks) || !marks.length) return;

    const ts = this.timeScale;
    const scale = pane.scale;
    const top = pane.top;
    const bottom = pane.top + pane.height;
    const BUY = STRATEGY_BUY;
    const SELL = STRATEGY_SELL;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, this.plotW, pane.height);
    ctx.clip();

    // 买卖价位一律画成「水平虚线」，不连斜线：斜线会被看成用户自己画的趋势线，
    // 而马丁格尔表达的是「跌到某个价位挂单」。每层买入价、持仓均价、止盈卖出价各一条横虚线。
    const groups = new Map();
    for (const m of marks) {
      if (!groups.has(m.cycle)) groups.set(m.cycle, []);
      groups.get(m.cycle).push(m);
    }
    // 模拟盘用「常驻挂单线」表达价位，不再画回测那种轮内水平虚线
    if (res.mode === 'live') groups.clear();
    for (const g of groups.values()) {
      const bs = g.filter((m) => m.type === 'buy');
      const ss = g.filter((m) => m.type === 'sell');
      if (!bs.length) continue;
      const x0 = ts.x(bs[0].i);
      const endMark = ss[0] || bs[bs.length - 1];
      // 未平仓轮也留一小段可见的横线（起止同点线长为 0）
      const x1 = Math.max(ts.x(endMark.i), x0 + 24);
      if (Math.max(x0, x1) < -20 || Math.min(x0, x1) > this.plotW + 20) continue;

      ctx.lineWidth = 1;
      // 每层买入价：淡蓝横虚线，从该层买点延伸到本轮结束
      ctx.strokeStyle = hexA(BUY, 0.34);
      ctx.setLineDash([4, 4]);
      for (const m of bs) {
        const y = scale.v2y(m.price);
        if (y < top - 1 || y > bottom + 1) continue;
        ctx.beginPath();
        ctx.moveTo(ts.x(m.i), y);
        ctx.lineTo(x1, y);
        ctx.stroke();
        this._strategyPriceLines.push({ kind: 'buy', price: m.price, y, x0: ts.x(m.i), x1 });
      }
      // 持仓均价：稍亮的点线，贯穿整轮
      const avg = g[g.length - 1].avg;
      if (Number.isFinite(avg)) {
        const ay = scale.v2y(avg);
        if (ay > top - 1 && ay < bottom + 1) {
          ctx.strokeStyle = hexA(BUY, 0.58);
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(x0, ay);
          ctx.lineTo(x1, ay);
          ctx.stroke();
          this._strategyPriceLines.push({ kind: 'avg', price: avg, y: ay, x0, x1 });
        }
      }
      // 止盈卖出价：橙色横虚线
      if (ss.length) {
        const sy = scale.v2y(ss[0].price);
        if (sy > top - 1 && sy < bottom + 1) {
          ctx.strokeStyle = hexA(SELL, 0.55);
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(x0, sy);
          ctx.lineTo(ts.x(ss[0].i), sy);
          ctx.stroke();
          this._strategyPriceLines.push({ kind: 'sell', price: ss[0].price, y: sy, x0, x1: ts.x(ss[0].i) });
        }
      }
      ctx.setLineDash([]);
    }

    // 买卖点**不再画三角 / 层号数字**：用户明确要求只用横虚线表达价位。
    // 上面的轮内横虚线（每层买入价 / 均价 / 止盈价）加上 _drawStrategyOrders 的
    // 常驻挂单横线已经足够；三角在一根 K 线连穿多档时还会叠成一团糊字。
    // _strategyMarkDraws 恒为空，供自检套件断言「确实没有任何买卖点标记」。
    ctx.restore();
  }

  /** 挂单价签：实色底 + 白字，和淡色的「最新价 / 盘前盘后」价签明显区分 */
  _drawOrderTag(ctx, text, y, color, alpha = 1) {
    ctx.save();
    ctx.font = `600 11px ${FONT}`;
    const w = Math.min(AXIS_W - 2, Math.max(34, Math.ceil(ctx.measureText(text).width) + 12));
    const h = 18;
    const x = this.plotW + 1;
    const top = y - h / 2;
    ctx.fillStyle = this.theme.bg;
    ctx.fillRect(x, top, AXIS_W - 2, h);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, top, w, h, [3, 0, 0, 3]);
    else ctx.rect(x, top, w, h);
    ctx.fillStyle = alpha >= 1 ? color : hexA(color, alpha);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y);
    ctx.restore();
    return { w, h };
  }

  /**
   * 模拟盘的加仓单 / 埋单：横虚线**一直**横贯整张 K 线版面（不随轮次或视口滚动消失），
   * 右端在价格轴上落一枚实色价签；左端写类型与单号，多个策略单叠加时也能分清。
   * 线永远画在真实价位，只有价签在重叠时上下错开（沿用 _priceLabelLayout 的口径）。
   */
  _drawStrategyOrders(ctx) {
    this._strategyOrderMarks = [];
    const lines = this.strategyOrders;
    if (!Array.isArray(lines) || !lines.length || !this.bars.length) return;
    const pane = this.panes[0];
    if (!pane || !pane.scale) return;
    const top = pane.top;
    const bottom = pane.top + pane.height;
    const h = 18;

    // 价签避让：先占住最新价 / 盘前盘后价的标签位置，再按价格从上往下排
    const occupied = [];
    if (this._livePriceMark) occupied.push(this._livePriceMark.labelY);
    if (this._extPriceMark) occupied.push(this._extPriceMark.labelY);
    const items = [];
    for (const ln of lines) {
      if (!Number.isFinite(ln.price) || ln.price <= 0) continue;
      const rawY = Math.round(pane.scale.v2y(ln.price)) + 0.5;
      // 手动缩放把挂单价挤出视口时，线贴到边缘而不是消失：横线始终在版面上，
      // 价签仍写真实价格（不伪造价位）。
      const y = clamp(rawY, top + 4, bottom - 4);
      items.push({ ln, y, clamped: Math.abs(rawY - y) > 0.5 });
    }
    if (!items.length) return;
    items.sort((a, b) => a.y - b.y);
    let lastY = -Infinity;
    for (const it of items) {
      let ly = it.y;
      const clash = (v) => occupied.some((v0) => Math.abs(v0 - v) < h + 2);
      for (let guard = 0; guard < 8 && clash(ly); guard += 1) ly += h + 2;
      if (ly - lastY < h + 2) ly = lastY + h + 2;
      it.labelY = Math.min(bottom - 10, Math.max(top + 10, ly));
      occupied.push(it.labelY);
      lastY = it.labelY;
    }

    // 供自检脚本断言：画了哪几条挂单线、线在哪个价位、价签挪到了哪里
    this._strategyOrderMarks = items.map((it) => ({
      price: it.ln.price, y: it.y, labelY: it.labelY, clamped: it.clamped,
      kind: it.ln.kind, orderNo: it.ln.orderNo,
    }));

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, this.plotW, pane.height);
    ctx.clip();
    for (const it of items) {
      const { ln, y } = it;
      const col = ln.color || (ln.kind === 'tp' ? STRATEGY_SELL : STRATEGY_BUY);
      // 虚线横贯绘图区：和画线工具拉出的实线趋势线区分开
      // 待触发的后续档位稍淡，但仍要有横线和价签（用户要求「没买入的加仓单也要标注」）
      const faint = !!ln.pending;
      ctx.strokeStyle = hexA(col, faint ? 0.42 : 0.55);
      ctx.lineWidth = 1.2;
      ctx.setLineDash(ln.kind === 'tp' ? [2, 3] : (faint ? [2, 5] : [6, 4]));
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);

      // 类型 + 单号放在右侧留白、紧挨价格轴价签：左上角是主图图例的地盘，
      // 放左边会被图例胶囊盖住，放右边也避开最新几根蜡烛。
      const tag = `${ln.preview ? '预览 ' : (ln.orderNo ? `#${ln.orderNo} ` : '')}${ln.label || (ln.kind === 'tp' ? '止盈' : '加仓')}`;
      ctx.font = `600 10px ${FONT}`;
      const tw = ctx.measureText(tag).width + 12;
      const tx = Math.max(6, this.plotW - tw - 8);
      // 跟着价格轴价签一起避让：多条挂单线被 clamp 到同一边缘时，若都取 y-8，
      // 右端这一摞类型标签会完全叠在一起糊成一团。
      const ty = Math.min(bottom - 16, Math.max(top + 2, it.labelY - 8));
      ctx.fillStyle = col;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') ctx.roundRect(tx, ty, tw, 15, 3);
      else ctx.rect(tx, ty, tw, 15);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, tx + 6, ty + 7.5);
    }
    ctx.restore();

    // 价格轴价签画在 clip 之外，压住刻度数字（_drawPriceTag 同款垫底）
    for (const it of items) {
      const col = it.ln.color || (it.ln.kind === 'tp' ? STRATEGY_SELL : STRATEGY_BUY);
      this._drawOrderTag(ctx, this._fmtValue(it.ln.price, this.digits), it.labelY, col,
        it.ln.pending ? 0.72 : 1);
    }
  }

  /**
   * AI 策略关键点位：入场 / 出场 / 止损 / 止盈 / 支撑 / 阻力。
   * 与挂单线的区别：这些是分析标注，不会成交，所以线更淡、左端写语义标签、
   * 右端只写价格（不占用价格轴的实色价签，避免和真实挂单混淆）。
   */
  _drawAiLevels(ctx) {
    this._aiLevelMarks = [];
    const list = this.aiLevels;
    if (!Array.isArray(list) || !list.length) return;
    const pane = this.panes[0];
    if (!pane || !pane.scale) return;
    const top = pane.top;
    const bottom = pane.top + pane.height;
    const t = this.theme;
    const up = this.colors.up;
    const down = this.colors.down;
    const COLOR = {
      entry: STRATEGY_BUY,
      exit: '#64748b',
      stop: down,          // 与中国习惯一致：亏损/风险用绿，红只留给上涨与盈利
      target: up,
      support: '#0ea5e9',
      resistance: '#f59e0b',
    };
    const items = [];
    for (const lv of list) {
      if (!Number.isFinite(lv.price) || lv.price <= 0) continue;
      const y = pane.scale.v2y(lv.price);
      if (!Number.isFinite(y) || y < top - 1 || y > bottom + 1) continue;
      items.push({ lv, y, color: COLOR[lv.kind] || STRATEGY_BUY });
    }
    if (!items.length) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, this.plotW, pane.height);
    ctx.clip();
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    for (const it of items) {
      ctx.strokeStyle = hexA(it.color, 0.55);
      ctx.beginPath();
      ctx.moveTo(0, it.y);
      ctx.lineTo(this.plotW, it.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 左端语义标签：自上而下排布，靠得太近时往下让（最多让 4 次，之后允许重叠）
    const labelH = 15;
    const placed = [];
    items.sort((a, b) => a.y - b.y);
    for (const it of items) {
      let ly = Math.max(top + 2, Math.min(bottom - labelH - 2, it.y - labelH / 2));
      let canPlace = true;
      for (let guard = 0; guard < 8; guard += 1) {
        if (!placed.some((v) => Math.abs(v - ly) < labelH + 1)) break;
        ly += labelH + 1;
        // 让到底边还躲不开就放弃这枚标签：宁可只留横线 + 右端价格，
        // 也不要把两个字糊在一起（支撑/阻力价位常挨得很近）。
        if (ly > bottom - labelH - 2) { canPlace = false; break; }
      }
      if (canPlace) placed.push(ly);
      if (canPlace) {
        const text = it.lv.label || '';
        ctx.font = `600 10px ${FONT}`;
        const tw = ctx.measureText(text).width + 12;
        ctx.fillStyle = it.color;
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(6, ly, tw, labelH, 3);
        else ctx.rect(6, ly, tw, labelH);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 12, ly + labelH / 2);
      }

      // 右端价格：淡底 + 同色字，压在最右侧空白处
      const price = this._fmtValue(it.lv.price, this.digits);
      ctx.font = `500 10px ${FONT}`;
      const pw = ctx.measureText(price).width + 10;
      const px = this.plotW - pw - 4;
      ctx.fillStyle = hexA(t.bg, 0.86);
      ctx.fillRect(px, it.y - 7, pw, 14);
      ctx.fillStyle = hexA(it.color, 0.95);
      ctx.textAlign = 'center';
      ctx.fillText(price, px + pw / 2, it.y);

      this._aiLevelMarks.push({ kind: it.lv.kind, price: it.lv.price, y: it.y, labelY: ly });
    }
    ctx.restore();
  }

  _drawAxes(ctx) {
    const t = this.theme;
    const { plotW, plotH, w, h } = this;
    ctx.save();

    // 价格轴背景与左边框
    ctx.fillStyle = t.bg;
    ctx.fillRect(plotW, 0, AXIS_W, h);
    ctx.strokeStyle = t.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plotW + 0.5, 0);
    ctx.lineTo(plotW + 0.5, plotH);
    ctx.stroke();

    ctx.font = `11px ${FONT}`;
    ctx.fillStyle = t.axisText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    for (const pane of this.panes) {
      const baseDigits = pane.kind === 'main' ? this.digits : (pane.digits == null ? 2 : pane.digits);
      // 固定小数位的副图（经济数据 / 溢价）在跨度很小时要临时多给一位：
      // CPI 落在 3.4~3.7 这种窄区间里，步长可能是 0.002，只按 1 位小数会出现四个「3.7」。
      const ticks = this._priceTicks(pane);
      const tickStep = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 0;
      const percentLike = pane.format === 'pct'
        || (pane.format === 'macro' && (pane.macroUnit === 'pct' || pane.macroUnit === 'r'));
      const digits = percentLike && tickStep > 0
        ? Math.max(baseDigits, Math.min(6, Math.max(0, Math.round(-Math.log10(tickStep)))))
        : baseDigits;
      // 色带型副图（市场宽度）不画 y 轴刻度：0/3/6/9/12 对色带没有意义
      if (!pane.hideAxis) {
        for (const v of ticks) {
          const y = pane.scale.v2y(v);
          if (y < pane.top + 4 || y > pane.top + pane.height - 4) continue;
          const label = pane.format === 'vol' ? fmtVol(v)
            : (pane.format === 'pct' ? fmtPctPoint(v, digits)
              : (pane.format === 'macro' ? axisMacroText(pane.macroUnit, digits, v) : fmtPrice(v, digits)));
          // 0 轴的刻度也加粗提亮，和 0 线一起构成「正负分界」
          const zero = pane.includeZero && v === 0;
          ctx.font = zero ? `600 11px ${FONT}` : `11px ${FONT}`;
          ctx.fillStyle = zero ? t.text : t.axisText;
          ctx.fillText(label, plotW + 8, y);
        }
      }
      // 分隔线
      if (pane.kind === 'sub' || this.panes.length > 1) {
        ctx.strokeStyle = t.sep;
        ctx.beginPath();
        ctx.moveTo(0, pane.top + pane.height + 0.5);
        ctx.lineTo(plotW, pane.top + pane.height + 0.5);
        ctx.stroke();
      }
    }

    // 主图/副图分隔处的拖拽手柄（提示高度可调）
    const div = this.mainDividerY();
    if (div !== null) {
      ctx.save();
      ctx.strokeStyle = hexA(t.muted, 0.55);
      ctx.lineWidth = 1;
      const cx = plotW / 2;
      for (let k = -1; k <= 1; k += 1) {
        const yy = Math.round(div + 0.5) + k * 2;
        ctx.beginPath();
        ctx.moveTo(cx - 11, yy);
        ctx.lineTo(cx + 11, yy);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 时间轴
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, plotH, w, AXIS_H);
    ctx.strokeStyle = t.border;
    ctx.beginPath();
    ctx.moveTo(0, plotH + 0.5);
    ctx.lineTo(w, plotH + 0.5);
    ctx.stroke();

    ctx.fillStyle = t.axisText;
    ctx.textAlign = 'center';
    const { from, to } = this.timeScale.visibleRange();
    for (const i of this._timeTicks(from, to, ctx)) {
      const x = this.timeScale.x(i);
      const future = i >= this.bars.length;
      if (!future && (x < 20 || x > plotW - 10)) continue;
      // 未来留白由 timeLabel 推算时间；越界/无法推算时返回空串，跳过而不是硬取 bars[i]
      const label = this.timeLabel(i);
      if (!label) continue;
      const box = this._timeLabelBox(i, ctx.measureText(label).width);
      ctx.textAlign = box.align;
      ctx.fillText(label, box.drawX, plotH + AXIS_H / 2);
    }
    ctx.textAlign = 'center';
    ctx.restore();

    // 美股盘前/盘后价：最后画，压在图轴上，避免被刻度文字盖住
    this._drawExtPrice(ctx);
    // 最新价线：压在刻度与盘前盘后价之上，随实时报价移动
    this._drawLivePrice(ctx);
    // 模拟盘挂单：常驻横虚线 + 右侧价格轴价签，压在最上层
    this._drawStrategyOrders(ctx);
    // AI 关键点位：语义标签 + 价位，压在挂单线之上（它是分析结论，优先被看见）
    this._drawAiLevels(ctx);
  }

  /** 最新价：实时报价优先，没有就回退最后一根收盘价 */
  _livePriceValue() {
    if (Number.isFinite(this.livePrice)) return this.livePrice;
    const last = this.bars[this.bars.length - 1];
    return last ? last.c : NaN;
  }

  /**
   * 右侧价格轴上「盘前/盘后价签」与「最新价签」的联合排布。
   *
   * 两枚标签同列、各高 h。价位接近时既不能各贴各的线（会糊成一团），
   * 也不能只把其中一枚甩开 20px（两个相近价格看起来隔得很远、整体重心还偏）。
   * 约定：两枚紧贴（中心距 = h），**整体以两条价位线的中点为对称中心**，
   * 上下次序跟随价格高低 —— 价高的那枚在上。虚线本身仍留在真实价位。
   * 返回 null = 不需要联合排布，各自贴自己的价位线。
   */
  /**
   * 两枚价签避让 —— TradingView price-axis-widget.ts 的
   * _fixLabelOverlap / recalculateOverlapping 口径：
   * 以主 series（最新价）标签为中心，重叠的另一枚按价格高低推到相邻位置；
   * 线仍画在真实价位，只有标签的 renderCoordinate 被挪动。
   * 不再用之前自造的「两枚以两条价位线中点对称」。
   */
  _priceLabelLayout(pane, h) {
    const q = this.extPrice;
    if (!q || !Number.isFinite(q.price) || !this.bars.length || this.replay.active) return null;
    const live = this._livePriceValue();
    if (!Number.isFinite(live) || live <= 0) return null;
    const extY = Math.round(pane.scale.v2y(q.price)) + 0.5;
    const liveY = Math.round(pane.scale.v2y(live)) + 0.5;
    const visible = (v) => v >= pane.top + 10 && v <= pane.top + pane.height - 10;
    // 任一条价位线出视口，对应绘制函数根本不画，谈不上联合排布
    if (!visible(extY) || !visible(liveY)) return null;
    // 间距够放下两枚标签就各贴各的线，位置最准确
    if (Math.abs(extY - liveY) >= h) return null;

    const extAbove = q.price >= live;         // 价高的标签在上
    let extLabelY = extAbove ? liveY - h : liveY + h;
    let liveLabelY = liveY;                   // 主标签不动
    // 整组超出视口时一起平移回去（TradingView shift the whole group），
    // 仍保持两枚紧贴、次序不倒挂，不做硬 clamp
    const minY = pane.top + 10 + h / 2;
    const maxY = pane.top + pane.height - 10 - h / 2;
    const top = Math.min(extLabelY, liveLabelY);
    const bottom = Math.max(extLabelY, liveLabelY);
    let shift = 0;
    if (top < minY) shift = minY - top;
    else if (bottom > maxY) shift = maxY - bottom;
    extLabelY += shift;
    liveLabelY += shift;
    return { extY, liveY, extLabelY, liveLabelY };
  }

  /**
   * 价格轴价签 —— TradingView PriceAxisViewRenderer 口径：
   * 实色不透明背景 + 对比色文字、靠绘图区一侧圆角、宽度随文字自适应、
   * 中心严格贴价位线。背景色由调用方给（最新价=涨跌色、盘前盘后=accent），
   * 颜色体系保持项目原样，只是不再用「空心描边 / 淡底淡字」。
   */
  _drawPriceTag(ctx, text, y, bg, opts = {}) {
    ctx.save();
    ctx.font = `${opts.bold === false ? '' : '600 '}11px ${FONT}`;
    const textW = ctx.measureText(text).width;
    const w = Math.min(AXIS_W - 2, Math.max(34, Math.ceil(textW) + 12));
    const h = 18;
    const x = this.plotW + 1;
    const top = y - h / 2;
    // 淡色半透明底会透出价格轴刻度（75,000.00 之类），两个数字糊在一起没法读。
    // 先用不透明主题底色把整行盖掉，再叠淡色 —— TradingView 用实色标签天然遮盖，
    // 这里保留「很淡」的观感但自己补一层垫底。
    ctx.fillStyle = this.theme.bg;
    ctx.fillRect(x, top, AXIS_W - 2, h);
    ctx.beginPath();
    // 价格轴在右侧：左侧圆角（TradingView drawRoundRectWithBorder 的单侧圆角）
    if (typeof ctx.roundRect === 'function') ctx.roundRect(x, top, w, h, [3, 0, 0, 3]);
    else ctx.rect(x, top, w, h);
    ctx.fillStyle = hexA(bg, PRICE_TAG_BG_ALPHA);
    ctx.fill();
    ctx.fillStyle = opts.fg || hexA(bg, PRICE_TAG_FG_ALPHA);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y);
    ctx.restore();
    return { w, h };
  }

  /**
   * 盘前/盘后价：一条 [2,2] 虚线横贯绘图区 + 价格轴上一枚实色价签。
   * 只画价位、不画 K 线：美股延长时段没有分时序列可取，硬拼会跨时段错位。
   * 颜色仍用项目原有的 accent，线的淡度也保持，只改线型与标签样式。
   */
  _drawExtPrice(ctx) {
    this._extPriceMark = null;
    const q = this.extPrice;
    if (!q || !Number.isFinite(q.price) || !this.bars.length) return;
    const pane = this.panes[0];
    if (!pane || !pane.scale) return;
    const y = Math.round(pane.scale.v2y(q.price)) + 0.5;
    // 价位不在当前视口高度内就不画（缩放/平移后会自然消失）
    if (y < pane.top + 10 || y > pane.top + pane.height - 10) return;
    const h = 18;
    const layout = this._priceLabelLayout(pane, h);
    const labelY = layout ? layout.extLabelY : y;
    this._extPriceMark = { price: q.price, y, labelY, paired: !!layout };

    const t = this.theme;
    const col = t.accent || '#2962ff';
    ctx.save();
    // TradingView HorizontalLineRenderer：drawHorizontalLine(ctx, y, 0, width)，
    // LineStyle.Dashed(lineWidth=1) → [2,2]
    ctx.strokeStyle = hexA(col, PRICE_LINE_ALPHA.ext);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(this.plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // 宽度够就写「盘后 329.80」，不够就只写价格
    const price = this._fmtValue(q.price, this.digits);
    const withTag = `${q.session || ''} ${price}`.trim();
    ctx.save();
    // 与 _drawPriceTag 的实际字体一致，否则 10px 量得下、11px 画出来会溢出标签
    ctx.font = `11px ${FONT}`;
    const text = ctx.measureText(withTag).width <= AXIS_W - 14 ? withTag : price;
    ctx.restore();
    const tag = this._drawPriceTag(ctx, text, labelY, col, { bold: false });
    this._extPriceMark.tagWidth = tag.w;
  }

  /**
   * 最新价：一条 [2,2] 虚线横贯绘图区 + 价格轴上一枚实色价签。
   * 颜色跟随最后一根 K 线的涨跌（this.colors 就是蜡烛用的那套涨跌色），
   * 线仍压淡一档、价签背景用完整涨跌色 —— 与 K 线颜色一致，颜色体系不变。
   * 价位取 app 写入的 livePrice，没有实时报价时回退到最后一根收盘价。
   */
  _drawLivePrice(ctx) {
    this._livePriceMark = null;
    if (!this.bars.length || this.replay.active) return;
    const pane = this.panes[0];
    if (!pane || !pane.scale) return;
    const last = this.bars[this.bars.length - 1];
    const price = this._livePriceValue();
    if (!Number.isFinite(price) || price <= 0) return;

    const y = Math.round(pane.scale.v2y(price)) + 0.5;
    // 价位被缩放/平移挤出主图就不画：硬贴到边界会让线和真实价格对不上
    if (y < pane.top + 10 || y > pane.top + pane.height - 10) return;

    const t = this.theme;
    const dark = t.bg !== '#ffffff';
    const rising = last.c >= last.o;
    const col = rising ? this.colors.up : this.colors.down;
    const pale = hexA(col, dark ? PRICE_LINE_ALPHA.dark : PRICE_LINE_ALPHA.light);

    ctx.save();
    // TradingView 的价格线横贯整个绘图区，不从最后一根 K 线起、也不画起点圆点
    ctx.strokeStyle = pale;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(this.plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    const label = this._fmtValue(price, this.digits);
    const h = 18;
    const layout = this._priceLabelLayout(pane, h);
    const labelY = layout ? layout.liveLabelY : y;
    const tag = this._drawPriceTag(ctx, label, labelY, col);

    // 供自检脚本断言：这条线画在哪个价位、价签在哪
    this._livePriceMark = {
      price, y, x0: 0, labelY, label, paired: !!layout, tagWidth: tag.w,
    };
  }

  _drawWatermark(ctx) {
    const t = this.theme;
    const pane = this.panes[0];
    ctx.save();
    ctx.fillStyle = t.watermark;
    ctx.font = `600 ${Math.min(46, this.plotW / 8)}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // 宏观标的的 symbol 是 MACRO:cn_gdp 这种内部编码，水印要显示中文名
    ctx.fillText(this.displayName || this.symbol, this.plotW / 2, pane.top + pane.height / 2);
    ctx.restore();
  }

  /* -------------------------------------------------------- 十字光标 */

  renderOverlay() {
    const ctx = this.overlayCtx;
    const t = this.theme;
    if (!this.w) return;
    ctx.clearRect(0, 0, this.w, this.h);

    this._drawLegend(ctx);

    if (!this.hover) return;

    const { x, y } = this.hover;
    if (x > this.plotW || y > this.plotH || x < 0 || y < 0) return;

    const pane = this.paneAt(y);
    ctx.save();
    ctx.strokeStyle = t.crosshair;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);

    // 吸附到最近 K 线中心（TradingView 口径）；外部直接设 hover 时也能现场算一次
    const crossX = this.hover.crossX == null ? this.snapCrossX(x).x : this.hover.crossX;
    const vx = Math.round(crossX) + 0.5;
    ctx.beginPath();
    ctx.moveTo(vx, 0);
    ctx.lineTo(vx, this.plotH);
    ctx.stroke();

    const hy = Math.round(y) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, hy);
    ctx.lineTo(this.plotW, hy);
    ctx.stroke();
    ctx.setLineDash([]);

    // 价格标签
    const price = pane.scale.y2v(y);
    const label = pane.kind === 'main'
      ? (this.valueUnit ? axisMacroText(this.valueUnit, this.digits, price) : fmtPrice(price, this.digits))
      : (pane.format === 'vol' ? fmtVol(price)
        : (pane.format === 'pct' ? fmtPctPoint(price, 3)
          : (pane.format === 'macro' ? axisMacroText(pane.macroUnit, pane.digits, price) : fmtPrice(price, 2))));
    this._axisLabel(ctx, label, this.plotW + 1, y, AXIS_W - 2, 18);

    // 时间标签与竖线共用吸附后的整数索引：显示该 K 线（或未来推算点）的时间。
    // 未来留白不 clamp 回最后一根，鼠标时间由 futureTimeAt 外推。
    const snapIdx = this.hover.index != null
      ? this.hover.index
      : Math.round(Math.max(0, this.timeScale.indexAt(x)));
    const tSec = snapIdx >= this.bars.length
      ? this.futureTimeAt(snapIdx)
      : this.i2t(snapIdx);
    const timeText = Number.isFinite(tSec) ? fmtFullTime(tSec, this.interval) : '--';
    ctx.font = `11px ${FONT}`;
    const tw = ctx.measureText(timeText).width + 14;
    // 标签贴在**竖线**下面（而不是鼠标原始 x）：两者差半根时看起来才是一条线一个日期
    this._axisLabel(ctx, timeText, clamp(crossX - tw / 2, 0, this.plotW - tw), this.plotH + 1, tw, AXIS_H - 2);

    ctx.restore();
  }

  _axisLabel(ctx, text, x, y, w, h) {
    const t = this.theme;
    ctx.save();
    ctx.fillStyle = t.labelBg;
    ctx.fillRect(x, y - h / 2, w, h);
    ctx.fillStyle = t.labelText;
    ctx.font = `11px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y);
    ctx.restore();
  }

  /**
   * 主图指标下方的「折叠」小开关，只画一个上下三角。
   *
   * 收起后指标**仍然照常计算和绘制**（线还在图上），只是不再画名称胶囊和数值 ——
   * 目的是把被图例压住的那几行 K 线让出来，而不是关掉指标。
   * 不写文字是有意的：它紧贴在指标胶囊下方，位置本身就是说明，
   * 多两个字反而要多占 30px 宽度。
   */
  _drawLegendToggle(ctx, x, y) {
    const count = this.indicators.filter((inst) => {
      const def = INDICATORS[inst.type];
      return def && def.pane === 'main';
    }).length;
    if (!count) return 0;   // 主图没指标就没必要出现这个开关

    const t = this.theme;
    const dark = t.bg !== '#ffffff';
    const w = 24;
    const h = 16;
    const hx = x;
    const hy = y - h / 2;
    // 窗口太窄时宁可不画，也别让它压到右侧价格轴
    if (hx + w > this.w - AXIS_W - 8) return 0;

    const hot = this.hover && this.hover.x >= hx && this.hover.x <= hx + w
      && this.hover.y >= hy && this.hover.y <= hy + h;

    rr(ctx, hx, hy, w, h, 4);
    ctx.fillStyle = hot
      ? (dark ? hexA('#ffffff', 0.20) : hexA('#000000', 0.10))
      : (dark ? hexA('#ffffff', 0.10) : hexA('#000000', 0.055));
    ctx.fill();
    ctx.strokeStyle = dark ? hexA('#ffffff', 0.20) : hexA('#000000', 0.12);
    ctx.lineWidth = 1;
    ctx.stroke();

    // 三角指向「点下去会发生什么」：展开时朝上（点了收起），收起时朝下
    const cx = hx + w / 2;
    const s = 3.6;
    ctx.strokeStyle = hot
      ? (dark ? hexA('#ffffff', 0.9) : hexA('#000000', 0.75))
      : (dark ? hexA('#ffffff', 0.66) : hexA('#000000', 0.50));
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (this.legendCollapsed) {
      ctx.moveTo(cx - s, y - 1.6);
      ctx.lineTo(cx, y + 1.6);
      ctx.lineTo(cx + s, y - 1.6);
    } else {
      ctx.moveTo(cx - s, y + 1.6);
      ctx.lineTo(cx, y - 1.6);
      ctx.lineTo(cx + s, y + 1.6);
    }
    ctx.stroke();

    this._legendHits.push({ x: hx, y: hy, w, h, action: 'collapse', key: null });
    return w;
  }

  /**
   * 右下角（时间轴右侧、价格轴下方）两个小开关，中间用竖线隔开：
   *   A = auto：价格轴恢复自适应（只动纵向，时间轴一根都不挪）
   *   L = log：对数坐标
   *
   * 放在轴交叉的这块「死角」里，既不压 K 线，也不和图例抢地方；
   * 平时是很淡的灰字，鼠标移上去浮出底色，打开后变淡蓝。
   */
  _drawAxisToggles(ctx) {
    const t = this.theme;
    const dark = t.bg !== '#ffffff';
    const x0 = this.plotW + 1;
    const y0 = this.plotH + 1;
    const boxW = AXIS_W - 2;
    const boxH = AXIS_H - 2;
    const cellW = boxW / 2;

    const cells = [
      { action: 'auto', label: 'A', x: x0, on: false },
      { action: 'log', label: 'L', x: x0 + cellW, on: Boolean(this.mainScale.log) },
    ];

    ctx.save();
    // 中缝
    ctx.strokeStyle = hexA(t.muted, 0.28);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x0 + cellW) + 0.5, y0 + 5);
    ctx.lineTo(Math.round(x0 + cellW) + 0.5, y0 + boxH - 5);
    ctx.stroke();

    ctx.font = `600 10px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const c of cells) {
      const hot = this.hover && this.hover.x >= c.x && this.hover.x <= c.x + cellW
        && this.hover.y >= y0 && this.hover.y <= y0 + boxH;
      if (c.on || hot) {
        rr(ctx, c.x + 2, y0 + 2, cellW - 4, boxH - 4, 3);
        ctx.fillStyle = c.on
          ? hexA(t.accent, dark ? 0.20 : 0.10)
          : (dark ? hexA('#ffffff', 0.10) : hexA('#000000', 0.05));
        ctx.fill();
      }
      ctx.fillStyle = c.on ? hexA(t.accent, 0.95) : hexA(t.muted, hot ? 0.85 : 0.45);
      ctx.fillText(c.label, c.x + cellW / 2, y0 + boxH / 2 + 0.5);
      this._legendHits.push({ x: c.x, y: y0, w: cellW, h: boxH, action: c.action, key: null });
    }
    ctx.restore();
  }

  /**
   * A（auto）：**只重算价格轴**，把每个 pane 的价格尺恢复成自适应
   * （拖动/缩放过价格轴之后 `auto` 会变 false，这里把它打开并重新贴合当前可见的 K 线）。
   *
   * 时间轴一律不动 —— 用户已经调好的位置和缩放不能被这个按钮改掉。
   * 贴合时用 `PriceScale.fit` 的 12% 留白，上下不会顶到边框。
   */
  fitPriceAuto() {
    if (!this.viewCount) return;
    // 有挂单线时：第 1 次点 A 保持「值域包含挂单价」（现状），第 2 次切到
    // 「只贴合可见 K 线」的舒适缩放，超出的挂单线由绘制层 clamp 贴边；之后再循环。
    // 没有挂单时 A 保持原来的纯自适应行为。
    if ((Array.isArray(this.strategyOrders) && this.strategyOrders.length)
      || (Array.isArray(this.aiLevels) && this.aiLevels.length)) {
      this._autoTap += 1;
      this.strategyFitOrders = this._autoTap % 2 === 1;
    } else {
      this.strategyFitOrders = true;
    }
    for (const p of this.panes) p.scale.resetAuto();
    this.render();
    this.renderOverlay();
  }

  /**
   * 画一个指标图例胶囊：实心底（浅色白底黑字 / 深色黑底白字）+ 名称 + 三个按钮。
   * 返回整块宽度，调用方接着往右画数值。主图和副图共用，避免两套样式。
   */
  _drawLegendChip(ctx, inst, c, x, y) {
    const t = this.theme;
    const def = inst ? INDICATORS[inst.type] : null;
    const visible = !inst || inst.visible !== false;
    const name = c ? c.name : (def ? def.label(inst.params) : '');

    const hasGear = !!(def && Array.isArray(def.params) && def.params.length);
    const acts = hasGear ? ['toggle', 'params', 'remove'] : ['toggle', 'remove'];
    const chipH = 16;
    const padX = 7;
    const btnW = 16;

    const dark = t.bg !== '#ffffff';
    const chipBg = dark ? '#000000' : '#ffffff';
    const chipFg = dark ? '#ffffff' : '#000000';
    const chipLine = dark ? hexA('#ffffff', 0.22) : hexA('#000000', 0.14);

    ctx.save();
    ctx.font = `11.5px ${FONT}`;   // 不加粗：胶囊本身是实心底，再加粗会糊成一团
    const nameW = ctx.measureText(name).width;
    const totalW = padX * 2 + nameW + 4 + acts.length * btnW;

    ctx.globalAlpha = visible ? 1 : 0.55;
    rr(ctx, x, y - chipH / 2, totalW, chipH, 4);
    ctx.fillStyle = chipBg;
    ctx.fill();
    ctx.strokeStyle = chipLine;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = chipFg;
    ctx.textAlign = 'left';
    ctx.fillText(name, x + padX, y);

    let bx = x + padX + nameW + 4;
    for (const act of acts) {
      const cx = bx + btnW / 2;
      const hot = this.hover && this.hover.x >= bx && this.hover.x <= bx + btnW
        && this.hover.y >= y - chipH / 2 && this.hover.y <= y + chipH / 2;
      if (hot) {
        rr(ctx, bx + 1, y - 7, btnW - 2, 14, 3);
        ctx.fillStyle = dark ? hexA('#ffffff', 0.16) : hexA('#000000', 0.08);
        ctx.fill();
      }
      const col = hot ? chipFg : (dark ? hexA('#ffffff', 0.62) : hexA('#000000', 0.55));
      this._legendIcon(ctx, act, cx, y, col, visible);
      this._legendHits.push({ x: bx, y: y - chipH / 2, w: btnW, h: chipH, action: act, key: inst ? inst.key : null });
      bx += btnW;
    }
    ctx.restore();
    return totalW;
  }

  /** 图例胶囊里的小图标：眼睛（可见/隐藏）、滑块（参数）、叉（删除） */
  _legendIcon(ctx, act, cx, cy, color, visible) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.2;
    ctx.lineCap = 'round';
    if (act === 'toggle') {
      ctx.beginPath();
      ctx.ellipse(cx, cy, 5, 3.4, 0, 0, Math.PI * 2);
      ctx.stroke();
      if (visible) {
        ctx.beginPath();
        ctx.arc(cx, cy, 1.7, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(cx - 5, cy + 4);
        ctx.lineTo(cx + 5, cy - 4);
        ctx.stroke();
      }
    } else if (act === 'params') {
      for (const dy of [-3, 3]) {
        ctx.beginPath();
        ctx.moveTo(cx - 5, cy + dy);
        ctx.lineTo(cx + 5, cy + dy);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(cx - 2, cy - 3, 1.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx + 2, cy + 3, 1.8, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(cx - 3.4, cy - 3.4);
      ctx.lineTo(cx + 3.4, cy + 3.4);
      ctx.moveTo(cx + 3.4, cy - 3.4);
      ctx.lineTo(cx - 3.4, cy + 3.4);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** 命中图例上的小按钮（坐标与绘制时一致，都是 CSS px） */
  _legendHit(x, y) {
    for (const h of (this._legendHits || [])) {
      if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h;
    }
    return null;
  }

  _legendAction(h) {
    if (!h) return;
    if (h.action === 'log') {
      this.setLogScale(!this.mainScale.log);
    } else if (h.action === 'auto') {
      this.fitPriceAuto();
    } else if (h.action === 'collapse') {
      // 只影响 overlay 上的图例文字，base 层（K 线 / 指标线）不用重绘
      this.legendCollapsed = !this.legendCollapsed;
      saveLegendCollapsed(this.legendCollapsed);
      this.renderOverlay();
    } else if (h.action === 'toggle') {
      this.toggleIndicator(h.key);
      if (this.onIndicatorAction) this.onIndicatorAction('toggle', h.key);
    } else if (h.action === 'remove') {
      this.removeIndicator(h.key);
      if (this.onIndicatorAction) this.onIndicatorAction('remove', h.key);
    } else if (h.action === 'params') {
      const r = this.host.getBoundingClientRect();
      const rect = {
        left: r.left + h.x,
        right: r.left + h.x + h.w,
        top: r.top + h.y,
        bottom: r.top + h.y + h.h,
        width: h.w,
        height: h.h,
      };
      if (this.onIndicatorAction) this.onIndicatorAction('params', h.key, rect);
    }
  }

  _drawLegend(ctx) {
    // 命中区先清空再判空退出：没有任何数据时（换标的瞬间 setData([])）图例不画，
    // 旧命中区留着的话，点空白处还会命中上一张图的胶囊按钮
    this._legendHits = [];
    if (!this.bars.length) return;
    const t = this.theme;
    const idx = this.hoverIndex();
    const bar = this.bars[idx];
    if (!bar) return;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.font = `11px ${FONT}`;

    // 主图图例（左侧让开工具栏）
    const pane = this.panes[0];
    let x = 46;
    let y = pane.top + 15;

    // 标的名是这一行里最该一眼看到的信息，比后面 11px 的周期/OHLC 大一号
    ctx.font = `600 15px ${FONT}`;
    ctx.fillStyle = t.text;
    const title = this.displayName || this.symbol;
    ctx.fillText(title, x, y);
    x += ctx.measureText(title).width + 6;

    ctx.font = `11px ${FONT}`;
    ctx.fillStyle = t.muted;
    // 周期写法与顶栏按钮一致：小写 m 是分钟，大写 M 才是月线
    const ivLabel = { '1h': '1H', '1d': '1D', '1w': '1W' }[this.interval] || this.interval;
    const meta = `${ivLabel} · ${this.sourceLabel || providerLabel(this.providerName)}`;
    ctx.fillText(meta, x, y);
    x += ctx.measureText(meta).width + 10;

    // 宏观蜡烛的 open 是「上一期的值」，涨跌按「较上期变化」显示（同比是百分点，
    // 不是 (收-开)/开 的百分比 —— 3.4→3.7 写成 +8.82% 会让人以为通胀涨了 8.82%）。
    const diff = Math.round((bar.c - bar.o) * 1e6) / 1e6;
    const chgRaw = bar.o ? (diff / bar.o) * 100 : 0;
    const chg = Math.abs(chgRaw) < 0.005 ? 0 : chgRaw;
    const col = diff >= 0 ? this.colors.up : this.colors.down;
    // 图例同样别把脏影线（68.47）当成真实低价显示
    const w = cleanWick(bar) || { l: bar.l, h: bar.h };
    const ohlc = `开 ${this._fmtValue(bar.o)}  高 ${this._fmtValue(w.h)}  低 ${this._fmtValue(w.l)}  收 ${this._fmtValue(bar.c)}`
      + (bar.period ? `  · ${bar.period}` : '');
    ctx.fillStyle = t.muted;
    ctx.fillText(ohlc, x, y);
    x += ctx.measureText(ohlc).width + 8;
    ctx.fillStyle = col;
    ctx.fillText(this.valueUnit
      ? macroDeltaText({ unit: this.valueUnit, digits: this.valueDigits }, diff)
      : `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, x, y);

    // 主图叠加指标：名称做成实心胶囊（浅色主题白底黑字 / 深色主题黑底白字），
    // 后面跟「可见·参数·删除」三个按钮。直接写在 K 线上会被蜡烛压住看不清。
    y += 22;   // 标题行用了 15px，行距要跟着放宽

    for (const inst of this.indicators) {
      const def = INDICATORS[inst.type];
      if (!def || def.pane !== 'main') continue;
      // 收起状态：胶囊和数值都不画。线本身在 base 层照常绘制，只是不写字
      if (this.legendCollapsed) continue;
      const c = this.compiled.find((x) => x.key === inst.key);
      const x0 = 46;
      const totalW = this._drawLegendChip(ctx, inst, c, x0, y);

      // 名称后面跟当前值
      let lx = x0 + totalW + 8;
      for (const s of (c ? c.series : [])) {
        if (s.type === 'band') continue;
        if (s.type === 'profile') {
          // VRVP 没有逐根的数值，但 POC 是这个指标最该被看到的数字
          if (s.pocPrice != null) {
            const txt = `POC ${this._fmtValue(s.pocPrice, this.digits)}`;
            ctx.fillStyle = hexA('#f59e0b', 0.9);
            ctx.fillText(txt, lx, y);
            lx += ctx.measureText(txt).width + 8;
          }
          continue;
        }
        // SMC 的盒子 / 结构线没有逐根数值，但「检测到几个」是该指标最该被看到的数字，
        // 用 summary 补在图例上，避免胶囊后面空一片。
        if (s.summary && !Array.isArray(s.values)) {
          ctx.fillStyle = t.muted;
          ctx.fillText(String(s.summary), lx, y);
          lx += ctx.measureText(String(s.summary)).width + 8;
          continue;
        }
        if (!Array.isArray(s.values)) continue;
        const v = s.values[idx];
        // 对比标的：画的是折算后的价格，但图例读「相对基准的涨跌幅」更有意义。
        // 没悬停时显示整段累计涨幅 —— 否则读到的正是基准点，永远是 0.00%
        const hovering = Boolean(this.hover && this.hover.index != null);
        const cmpTxt = Array.isArray(s.pctValues)
          ? fmtPctPoint((!hovering && Number.isFinite(s.pctTotal)) ? s.pctTotal : s.pctValues[idx], 2)
          : null;
        const txt = cmpTxt != null
          ? cmpTxt
          : (c.format === 'vol'
            ? (Number.isFinite(v) ? fmtVol(v) : '--')
            : (c.format === 'pct'
              ? fmtPctPoint(v, c.digits == null ? 3 : c.digits)
              : (c.format === 'macro'
                ? macroText(c.macroUnit, c.digits, v)
                : (Number.isFinite(v) ? fmtPrice(v, this.digits) : '--'))));
        ctx.fillStyle = s.color;
        ctx.fillText(txt, lx, y);
        lx += ctx.measureText(txt).width + 8;
      }
      y += 18;
    }

    // 折叠开关画在指标行的**正下方**、和胶囊左对齐。
    // 放标题行末尾离指标太远，眼睛要来回跳；收起时 y 正好停在没有指标的第一行。
    this._drawLegendToggle(ctx, 46, y);

    // 副图图例：和主图同一套胶囊 + 三个按钮（只写一行彩色文字时几乎看不见）
    for (const p of this.panes) {
      if (p.kind !== 'sub') continue;
      const c = p.items[0];
      if (!c) continue;
      const inst = this.indicators.find((i) => i.key === c.key);
      const ly = p.top + 15;
      const x0 = 10;
      let lx = x0 + this._drawLegendChip(ctx, inst, c, x0, ly) + 8;
      for (const s of c.series) {
        if (s.noValue) continue;   // 多横带指标（如市场宽度 12 行）不在图例里堆数值
        // points（红区低点）/ profile 这类序列没有逐根数值，跳过；
        // 不判断的话 s.values[idx] 直接抛 undefined[999]，整帧渲染会断在这里
        if (!Array.isArray(s.values)) continue;
        const v = s.values[idx];
        const dg = c.digits == null ? 2 : c.digits;
        let txt;
        if (s.type === 'hist') txt = Number.isFinite(v) ? fmtPrice(v, dg) : '--';
        else if (c.format === 'vol') txt = Number.isFinite(v) ? fmtVol(v) : '--';
        else if (c.format === 'pct') txt = fmtPctPoint(v, dg);
        else if (c.format === 'macro') txt = macroText(c.macroUnit, dg, v);
        else txt = Number.isFinite(v) ? fmtPrice(v, dg) : '--';
        ctx.fillStyle = s.color;
        ctx.fillText(txt, lx, ly);
        lx += ctx.measureText(txt).width + 8;
      }

      // 色带型指标（用 base 分行的）：左侧标出每行是谁，第一行由指标名占位。
      // 文字压在彩色色带上，用「白字 + 黑描边」保证任何底色都看得清
      const bands = c.series.filter((s) => s.base != null);
      if (bands.length > 1) {
        ctx.save();
        ctx.font = `9px ${FONT}`;
        ctx.textAlign = 'left';
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.fillStyle = '#fff';
        for (let k = 1; k < bands.length; k += 1) {
          const s = bands[k];
          const y = p.scale.v2y(s.base + 0.5);
          ctx.strokeText(s.label, 5, y);
          ctx.fillText(s.label, 5, y);
        }
        ctx.restore();
      }
    }

    // 右下角轴交叉处的 A（自动铺满）/ L（对数坐标），画在最后，压在图例之上
    this._drawAxisToggles(ctx);

    ctx.restore();
  }

  /* ------------------------------------------------------------ 交互 */

  _bind() {
    const el = this.host;
    el.addEventListener('pointerdown', (e) => this._onDown(e));
    el.addEventListener('pointermove', (e) => this._onMove(e));
    el.addEventListener('pointerup', (e) => this._onUp(e));
    el.addEventListener('pointercancel', (e) => this._onUp(e));
    el.addEventListener('pointerleave', () => this._onLeave());
    el.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
    el.addEventListener('dblclick', () => this.resetView());
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  _pos(e) {
    const r = this.host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _onDown(e) {
    const { x, y } = this._pos(e);

    // 图例胶囊上的「可见 / 参数 / 删除」优先，别让它变成拖图
    const lh = this._legendHit(x, y);
    if (lh) {
      // 参数弹层要挡住 app 里那条「点到别处就关弹层」的 document 监听，
      // 否则刚打开就被同一次 pointerdown 关掉
      if (lh.action === 'params') e.stopPropagation();
      this._legendAction(lh);
      return;
    }
    // 合成事件 / 指针已释放时 setPointerCapture 会抛 NotFoundError，
    // 不能让它打断后续的拖拽逻辑
    try { this.host.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.host.classList.add('is-grabbing');

    if (this.tool) {
      this._placeToolPoint(x, y);
      return;
    }

    // 主图/副图分隔条：拖动调整副图高度
    const div = this.mainDividerY();
    if (div !== null && x < this.plotW && Math.abs(y - div) <= 6) {
      this.drag = { kind: 'paneResize' };
      this.host.style.cursor = 'row-resize';
      return;
    }

    if (x > this.plotW && y < this.plotH) {
      const pane = this.paneAt(y);
      this.drag = { kind: 'price', pane, lastY: y };
      return;
    }
    if (y > this.plotH) {
      this.drag = { kind: 'time', lastX: x };
      return;
    }

    // 画线命中
    const handle = this.drawings.hitHandle(x, y);
    if (handle !== null) {
      const d = this.drawings.get(this.drawings.selected);
      this.drag = { kind: 'handle', id: d.id, index: handle, snapshot: d.pts.map((p) => ({ ...p })) };
      return;
    }
    const hit = this.drawings.hitTest(x, y);
    if (hit) {
      this.drawings.selected = hit.id;
      const d = this.drawings.get(hit.id);
      this.drag = { kind: 'moveDrawing', id: d.id, startX: x, startY: y, snapshot: d.pts.map((p) => ({ ...p })) };
      this.render();
      return;
    }
    if (this.drawings.selected) {
      this.drawings.selected = null;
      this.render();
    }

    this.drag = {
      kind: 'pan',
      lastX: x,
      lastY: y,
      pane: this.paneAt(y),
      startMin: this.paneAt(y).scale.min,
      startMax: this.paneAt(y).scale.max,
    };
  }

  /**
   * 十字线竖线吸附（TradingView chart-model.ts::setAndSaveCurrentPosition）：
   * coordinateToIndex(x, true) 取**最近一根 K 线的整数索引**，竖线画在
   * indexToCoordinate(index) 即 K 线中心；Magnet 只影响水平线价格，与时间轴无关。
   * 未来留白也按索引吸附（上限取可见右边缘），鼠标时间由 futureTimeAt 外推。
   */
  snapCrossX(x) {
    const ts = this.timeScale;
    const futureTo = Math.ceil(ts.indexAt(this.plotW));
    const idx = clamp(Math.round(ts.indexAt(x)), 0, Math.max(0, futureTo));
    return { idx, x: ts.x(idx) };
  }

  /**
   * 视口动过之后，把十字光标重新钉到「鼠标当前所在的那根 K 线」上。
   *
   * 指针的屏幕坐标没变，但时间轴被拖动 / 触控板左右滑 / 缩放之后，
   * **同一个像素对应的 K 线已经换了**。不重算就会出现：竖线还留在旧的像素位置，
   * 底部日期标签也仍是滑动前那根 —— 图在动、日期不动（触控板 deltaX 平移时最明显）。
   */
  _syncHover() {
    const h = this.hover;
    if (!h || !Number.isFinite(h.x)) return false;
    if (h.x < 0 || h.x > this.plotW) return false;   // 指针在右侧价格轴上，没有 K 线可指
    const snap = this.snapCrossX(h.x);
    if (snap.idx === h.index && Math.abs(snap.x - h.crossX) < 0.01) return false;
    h.index = snap.idx;
    h.crossX = snap.x;
    return true;
  }

  _onMove(e) {
    const { x, y } = this._pos(e);
    // 竖线、时间标签、图例索引统一吸附到 K 线中心；hover.x 保留鼠标原始坐标，
    // 图例/参数按钮的命中检测不会被半根 bar 的偏移带偏。
    const snap = this.snapCrossX(x);
    this.hover = { x, y, index: snap.idx, crossX: snap.x };

    // 悬停在分隔条上给出可拖拽的光标提示
    if (!this.drag && !this.tool) {
      const div = this.mainDividerY();
      const near = div !== null && x < this.plotW && Math.abs(y - div) <= 6;
      const onBtn = !!this._legendHit(x, y);
      this.host.style.cursor = onBtn ? 'pointer' : (near ? 'row-resize' : 'default');
    }

    if (this.drag) {
      const d = this.drag;
      if (d.kind === 'pan') {
        const dx = x - d.lastX;
        const dy = y - d.lastY;
        d.lastX = x;
        d.lastY = y;
        this.timeScale.panPixels(dx);
        if (d.pane.scale.auto === false) d.pane.scale.panPixels(-dy);
        // 图被拖走了：指针没动，但它下面的 K 线换了 —— 竖线与日期标签要跟着重算
        this._syncHover();
        this._maybeLoadHistory();
        this.render();
      } else if (d.kind === 'price') {
        d.pane.scale.zoomAt(y, Math.exp((y - d.lastY) * 0.006));
        d.lastY = y;
        this.render();
      } else if (d.kind === 'paneResize') {
        const subsN = this.panes.filter((p) => p.kind === 'sub').length;
        if (subsN) {
          const gapTotal = PANE_GAP * subsN;
          const avail = Math.max(1, this.plotH - gapTotal);
          const top = 110;
          const bottom = Math.max(top, this.plotH - gapTotal - 56);
          this.mainRatioCustom = true;
          this.mainRatio = clamp(clamp(y, top, bottom) / avail, 0.3, 0.88);
          this._layout();
          this.render();
        }
      } else if (d.kind === 'time') {
        const dx = x - d.lastX;
        d.lastX = x;
        this.timeScale.panPixels(dx);
        this._syncHover();          // 同上：时间轴动了，指针下的 K 线跟着变
        this._maybeLoadHistory();
        this.render();
      } else if (d.kind === 'moveDrawing') {
        const item = this.drawings.get(d.id);
        if (item) {
          // 位移也按整根吸附：锚点本来就落在 bar 中心，跟手量到小数就会「歪半根」
          const di = Math.round(this.timeScale.indexAt(x) - this.timeScale.indexAt(d.startX));
          const dp = this.panes[0].scale.y2v(d.startY) - this.panes[0].scale.y2v(y);
          item.pts = d.snapshot.map((p) => ({ t: this.i2t(this.t2i(p.t) + di), p: p.p + dp }));
          this.render();
        }
      } else if (d.kind === 'handle') {
        const item = this.drawings.get(d.id);
        if (item) {
          item.pts[d.index] = { t: this.snapT(this.i2t(this.timeScale.indexAt(x))), p: this.panes[0].scale.y2v(y) };
          this.render();
        }
      }
    } else if (this.pending) {
      this.render();
    }

    this.renderOverlay();
    if (this.onHover) this.onHover(this.hover);
  }

  _onUp() {
    if (this.drag) {
      if (this.drag.kind === 'moveDrawing' || this.drag.kind === 'handle'
        || this.drag.kind === 'paneResize') this.emitChange();
      this.drag = null;
    }
    if (!this.tool) this.host.style.cursor = 'default';
    this.host.classList.remove('is-grabbing');
  }

  _onLeave() {
    this.hover = null;
    if (!this.tool && !this.drag) this.host.style.cursor = 'default';
    this.renderOverlay();
  }

  _onWheel(e) {
    e.preventDefault();
    const { x, y } = this._pos(e);
    // 按「行」滚动的设备（部分鼠标）要换算成像素
    const mul = e.deltaMode === 1 ? 16 : 1;
    const dx = e.deltaX * mul;
    const dy = e.deltaY * mul;

    // 妙控鼠标 / 触控板左右滑 = 平移时间轴（方向和「拖动图表」一致：往右滑看更早）
    if (Math.abs(dx) > Math.abs(dy)) {
      this.timeScale.panPixels(-dx);
      this.timeScale.count = this.viewCount;
      // 指针停在原地，但图滑走了：竖线与底部日期标签必须重算到新的那根 K 线
      this._syncHover();
      this._maybeLoadHistory();
      this.render();
      this.renderOverlay();
      return;
    }

    const factor = Math.exp(-dy * 0.0015);
    if (x > this.plotW && y < this.plotH) {
      const pane = this.paneAt(y);
      pane.scale.zoomAt(y, clamp(factor, 0.7, 1.4));
      this.render();
    } else {
      this.timeScale.zoomAt(clamp(x, 0, this.plotW), clamp(factor, 0.5, 2));
      this.timeScale.count = this.viewCount;
      this._syncHover();          // 缩放也换了像素→K 线的映射
      this._maybeLoadHistory();
      this.render();
    }
    this.renderOverlay();
  }

  _maybeLoadHistory() {
    if (this.replay.active || this._noMoreHistory) return;
    if (Date.now() < (this._historyBackoffUntil || 0)) return;   // 上次失败，先歇 2.5 秒
    // 判断标准是「左边缘离最早那根还有几根」，不是 rightOffset+可见数 跟总数比。
    // 旧写法在补完一页后差值永远不达标，于是只补了第二页就停 —— 图上就卡在 2021 年。
    const { from } = this.timeScale.visibleRange();
    if (from >= 80 || this._loadingHistory) return;
    const before = this.bars.length;
    this._loadingHistory = true;
    Promise.resolve(this.onNeedHistory && this.onNeedHistory())
      .then((older) => {
        // 返回空数组，或者给了数据但一根都没插进去 → 数据源到头了，别再白拉
        if (Array.isArray(older) && (!older.length || this.bars.length === before)) {
          this._noMoreHistory = true;
        }
        // null = 这次没拿到（网络/限流），退避一会儿再试，别在左边缘疯狂重试
        if (older == null) this._historyBackoffUntil = Date.now() + 2500;
      })
      .catch(() => { this._historyBackoffUntil = Date.now() + 2500; })
      .finally(() => {
        setTimeout(() => { this._loadingHistory = false; }, 600);
      });
  }

  /* --------------------------------------------------------- 画线工具 */

  setTool(tool) {
    this.tool = tool;
    this.pending = null;
    this.host.style.cursor = tool ? 'crosshair' : 'default';
    if (!tool) {
      this.drawings.selected = null;
    }
    this.render();
  }

  _placeToolPoint(x, y) {
    const tool = this.tool;
    const def = TOOLS[tool];
    if (!def) return;
    // 横坐标吸附到最近的 bar 中心；价格保持连续（不强吸 OHLC，画区间要被 K 线外的位置允许）
    const pt = { t: this.snapT(this.i2t(this.timeScale.indexAt(x))), p: this.panes[0].scale.y2v(y) };
    if (!this.pending) {
      this.pending = { type: tool, pts: [pt] };
      if (def.points === 1) this._finishTool();
      return;
    }
    this.pending.pts.push(pt);
    if (this.pending.pts.length >= def.points) this._finishTool();
  }

  _finishTool() {
    if (this.pending && this.pending.pts.length) {
      this.drawings.add(this.pending.type, this.pending.pts, '#2962ff');
    }
    this.pending = null;
    const done = this.tool;
    this.tool = null;
    this.host.style.cursor = 'default';
    if (this.onToolDone) this.onToolDone(done);
    this.render();
    this.renderOverlay();
  }

  cancelTool() {
    if (this.pending) { this.pending = null; this.render(); }
    this.setTool(null);
  }

  resetView() {
    this.timeScale.barSpacing = 8;
    this.timeScale.scrollToRealtime();
    this.timeScale.count = this.viewCount;
    for (const p of this.panes) p.scale.resetAuto();
    this._syncHover();       // 视口跳回最新，光标所指的 K 线也换了
    this.render();
    this.renderOverlay();
  }

  scrollToRealtime() {
    this.timeScale.scrollToRealtime();
    this._syncHover();
    this.render();
    this.renderOverlay();
  }

  /* ------------------------------------------------------------ 回放 */

  startReplay(fromRatio = 0.35) {
    if (!this.bars.length) return;
    const start = Math.max(30, Math.floor(this.bars.length * fromRatio));
    this.replay.active = true;
    this.replay.index = start;
    this.replay.playing = false;
    this.timeScale.count = this.viewCount;
    this.timeScale.barSpacing = 8;
    this.timeScale.scrollToRealtime();
    this._layout();
    this.render();
    this.renderOverlay();
  }

  replayStep(n = 1) {
    if (!this.replay.active) return;
    this.replay.index = clamp(this.replay.index + n, 10, this.bars.length);
    this.timeScale.count = this.viewCount;
    this._layout();
    this.render();
    this.renderOverlay();
  }

  /** 跳到指定位置（进度条拖动用）：index 可以是小数，内部取整并夹到 [10, 总数] */
  seekReplay(index) {
    if (!this.replay.active) return;
    const next = clamp(Math.round(index), 10, this.bars.length);
    if (next === this.replay.index) return;
    this.replay.index = next;
    this.timeScale.count = this.viewCount;
    this._layout();
    this.render();
    this.renderOverlay();
  }

  replayPlay() {
    if (!this.replay.active) return;
    this.replay.playing = true;
    clearInterval(this.replay.timer);
    this.replay.timer = setInterval(() => {
      if (this.replay.index >= this.bars.length) { this.replayPause(); return; }
      this.replayStep(1);
    }, 1000 / this.replay.speed);
  }

  replayPause() {
    this.replay.playing = false;
    clearInterval(this.replay.timer);
    this.replay.timer = null;
  }

  setReplaySpeed(s) {
    this.replay.speed = s;
    if (this.replay.playing) this.replayPlay();
  }

  stopReplay() {
    this.replayPause();
    this.replay.active = false;
    this.replay.index = 0;
    this.timeScale.count = this.viewCount;
    this.timeScale.scrollToRealtime();
    this._layout();
    this.render();
    this.renderOverlay();
  }

  /* ------------------------------------------------------------ 其它 */

  emitChange() {
    if (this.onChange) this.onChange(this);
  }

  setIndicatorColorsAuto() {
    let n = 0;
    for (const inst of this.indicators) {
      inst.colors = inst.colors.map(() => SERIES_COLORS[(n++) % SERIES_COLORS.length]);
    }
  }

  screenshot() {
    const dpr = window.devicePixelRatio || 1;
    const c = document.createElement('canvas');
    c.width = this.w * dpr;
    c.height = this.h * dpr;
    const ctx = c.getContext('2d');
    ctx.fillStyle = this.theme.bg;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(this.base, 0, 0);
    ctx.drawImage(this.overlay, 0, 0);
    return c.toDataURL('image/png');
  }
}

export { INDICATOR_ORDER, INDICATORS };
