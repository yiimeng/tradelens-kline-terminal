/* AI 策略规格（DSL）→ 可执行回测。**纯函数、无 DOM**，可直接在 Node 里单测。
 *
 * 为什么不 eval 模型返回的 JS：
 *   1) 渲染层 CSP 是 script-src 'self'，eval 本来就被禁；
 *   2) 模型生成的任意代码等于把「全量资金 + 本机文件」交给一次随机输出；
 *   3) 回测必须可复现、可审计，规则 DSL 能做到，任意代码不能。
 * 所以模型只负责产出一份**白名单 JSON 规格**（指标 / 算子 / 参数 / 风控），
 * 由这里的编译器翻成可执行状态机。等价于「生成策略代码」，但不可注入。
 *
 * 与 strategies.js 的输出契约完全一致：{ id, params, marks, cycles, equity, stats }，
 * 所以右侧面板的统计卡、成交列表、chart.js 的绘制都不用为 AI 策略写第二套。
 */

export const SPEC_VERSION = 1;

export const STRATEGY_TYPES = [
  'trend', 'mean_reversion', 'breakout', 'grid', 'dca', 'momentum', 'other',
];

/** 每个条件下的比较算子 */
export const OPERATORS = ['>', '<', '>=', '<=', 'crossUp', 'crossDown'];

/**
 * 白名单指标：args 决定它需要哪些数值参数（用 lenParam 时可引用参数表）。
 *
 * 这份名单必须覆盖「程序里能加到图上的指标」里可用于回测的部分，
 * 否则用户说「用 MACD / KDJ / TWO 的三色」时模型只能瞎猜。
 * 每个操作数还支持 `shift`：读 i-shift 根之前的值（TWO 的「20 根前收盘」就靠它）。
 */
export const INDICATORS = {
  close: { args: [] },
  open: { args: [] },
  high: { args: [] },
  low: { args: [] },
  volume: { args: [] },
  const: { args: ['value'] },
  sma: { args: ['len'] },
  ema: { args: ['len'] },
  rsi: { args: ['len'] },
  atr: { args: ['len'] },
  hh: { args: ['len'] },
  ll: { args: ['len'] },
  boll_up: { args: ['len', 'k'] },
  boll_mid: { args: ['len'] },
  boll_dn: { args: ['len', 'k'] },
  macd_dif: { args: ['fast', 'slow', 'signal'] },
  macd_dea: { args: ['fast', 'slow', 'signal'] },
  // 与程序内「副图」指标一一对应，参数名沿用面板上的叫法
  kdj_k: { args: ['len', 'smoothK', 'smoothD'] },
  kdj_d: { args: ['len', 'smoothK', 'smoothD'] },
  kdj_j: { args: ['len', 'smoothK', 'smoothD'] },
  cci: { args: ['len'] },
  wpr: { args: ['len'] },
  obv: { args: [] },
  vwap: { args: [] },
  // RMA（CHN-RMA / TWO 的均线族）按 Wilder 平滑，和 ema 不同，单独给一个
  rma: { args: ['len'] },
  // hlc3 = (高+低+收)/3，TWO / CHN-RMA 都用这个价源
  hlc3: { args: [] },
};

const LENGTH_RANGE = [2, 400];
const SHIFT_RANGE = [0, 400];
const MAX_CONDITIONS = 6;
const MAX_DEPTH = 3;

/** 各数值参数的合法区间（按参数名分，较 k 在布林是带宽、在 KDJ 是平滑周期） */
const ARG_RANGE = {
  len: [2, 400],
  k: [0.5, 5],
  fast: [2, 200],
  slow: [3, 400],
  signal: [2, 100],
  smoothK: [1, 20],
  smoothD: [1, 20],
};

const num = (v) => (typeof v === 'number' ? v : Number(v));
const fin = (v) => Number.isFinite(v);

/* ------------------------------------------------------------ 指标序列 */

/** 只算一次、按签名缓存：同一段回测里多条条件共用 EMA(20) 时不会重复算 */
function makeSeries(bars, cache) {
  const n = bars.length;
  const close = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const b = bars[i];
    close[i] = fin(b.c) ? b.c : (i ? close[i - 1] : 0);
    high[i] = fin(b.h) ? b.h : close[i];
    low[i] = fin(b.l) ? b.l : close[i];
  }
  const blank = () => new Array(n).fill(null);
  const memo = (key, build) => {
    if (!cache.has(key)) cache.set(key, build());
    return cache.get(key);
  };

  const sma = (len) => memo(`sma:${len}`, () => {
    const out = blank();
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += close[i];
      if (i >= len) sum -= close[i - len];
      if (i >= len - 1) out[i] = sum / len;
    }
    return out;
  });

  const ema = (len) => memo(`ema:${len}`, () => {
    const out = blank();
    const k = 2 / (len + 1);
    let prev = null;
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      if (i < len) sum += close[i];
      if (i === len - 1) { prev = sum / len; out[i] = prev; }
      else if (i >= len) { prev = close[i] * k + prev * (1 - k); out[i] = prev; }
    }
    return out;
  });

  const rsi = (len) => memo(`rsi:${len}`, () => {
    const out = blank();
    let gain = 0;
    let loss = 0;
    for (let i = 1; i < n; i += 1) {
      const d = close[i] - close[i - 1];
      const up = d > 0 ? d : 0;
      const dn = d < 0 ? -d : 0;
      if (i <= len) {
        gain += up; loss += dn;
        if (i === len) {
          gain /= len; loss /= len;
          out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
        }
      } else {
        gain = (gain * (len - 1) + up) / len;
        loss = (loss * (len - 1) + dn) / len;
        out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
      }
    }
    return out;
  });

  const atr = (len) => memo(`atr:${len}`, () => {
    const out = blank();
    const tr = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const pc = i ? close[i - 1] : close[i];
      tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - pc), Math.abs(low[i] - pc));
    }
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += tr[i];
      if (i === len - 1) out[i] = sum / len;
      else if (i >= len) {
        out[i] = (out[i - 1] * (len - 1) + tr[i]) / len;
      }
    }
    return out;
  });

  const hh = (len) => memo(`hh:${len}`, () => {
    const out = blank();
    for (let i = len - 1; i < n; i += 1) {
      let m = -Infinity;
      for (let j = i - len + 1; j <= i; j += 1) if (high[j] > m) m = high[j];
      out[i] = m;
    }
    return out;
  });

  const ll = (len) => memo(`ll:${len}`, () => {
    const out = blank();
    for (let i = len - 1; i < n; i += 1) {
      let m = Infinity;
      for (let j = i - len + 1; j <= i; j += 1) if (low[j] < m) m = low[j];
      out[i] = m;
    }
    return out;
  });

  const boll = (len, k) => memo(`boll:${len}:${k}`, () => {
    const mid = sma(len);
    const up = blank();
    const dn = blank();
    for (let i = len - 1; i < n; i += 1) {
      let acc = 0;
      for (let j = i - len + 1; j <= i; j += 1) acc += (close[j] - mid[i]) ** 2;
      const sd = Math.sqrt(acc / len);
      up[i] = mid[i] + k * sd;
      dn[i] = mid[i] - k * sd;
    }
    return { mid, up, dn };
  });

  const hlc3 = memo('hlc3', () => {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i += 1) out[i] = (high[i] + low[i] + close[i]) / 3;
    return out;
  });

  /** Wilder 平滑（RMA）：CHN-RMA 与部分指标用这个口径，和 EMA 的 2/(n+1) 不同 */
  const rma = (len) => memo(`rma:${len}`, () => {
    const out = blank();
    const k = 1 / len;
    let prev = null;
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      if (i < len) sum += hlc3[i];
      if (i === len - 1) { prev = sum / len; out[i] = prev; }
      else if (i >= len) { prev = hlc3[i] * k + prev * (1 - k); out[i] = prev; }
    }
    return out;
  });

  const obv = () => memo('obv', () => {
    const out = blank();
    let acc = 0;
    for (let i = 0; i < n; i += 1) {
      const v = Number.isFinite(bars[i].v) ? bars[i].v : 0;
      if (i > 0) {
        if (close[i] > close[i - 1]) acc += v;
        else if (close[i] < close[i - 1]) acc -= v;
      }
      out[i] = acc;
    }
    return out;
  });

  const vwap = () => memo('vwap', () => {
    const out = blank();
    let pv = 0;
    let vv = 0;
    for (let i = 0; i < n; i += 1) {
      const v = Number.isFinite(bars[i].v) ? bars[i].v : 0;
      pv += hlc3[i] * v;
      vv += v;
      out[i] = vv > 0 ? pv / vv : null;
    }
    return out;
  });

  const cci = (len) => memo(`cci:${len}`, () => {
    const out = blank();
    for (let i = len - 1; i < n; i += 1) {
      let m = 0;
      for (let j = i - len + 1; j <= i; j += 1) m += hlc3[j];
      m /= len;
      let dev = 0;
      for (let j = i - len + 1; j <= i; j += 1) dev += Math.abs(hlc3[j] - m);
      dev /= len;
      out[i] = dev > 0 ? (hlc3[i] - m) / (0.015 * dev) : 0;
    }
    return out;
  });

  const wpr = (len) => memo(`wpr:${len}`, () => {
    const out = blank();
    const h = hh(len);
    const l = ll(len);
    for (let i = len - 1; i < n; i += 1) {
      const span = h[i] - l[i];
      out[i] = span > 0 ? ((close[i] - h[i]) / span) * -100 : -50;
    }
    return out;
  });

  /** KDJ：RSV 用 length 根高低，K/D 分别是 m1/m2 周期的 Wilder 式递推（与面板同口径） */
  const kdj = (len, m1, m2) => memo(`kdj:${len}:${m1}:${m2}`, () => {
    const k = blank();
    const d = blank();
    const j = blank();
    let pk = 50;
    let pd = 50;
    const hi = hh(len);
    const lo = ll(len);
    for (let i = len - 1; i < n; i += 1) {
      const span = hi[i] - lo[i];
      const rsv = span === 0 ? 50 : ((close[i] - lo[i]) / span) * 100;
      pk = ((m1 - 1) * pk + rsv) / m1;
      pd = ((m2 - 1) * pd + pk) / m2;
      k[i] = pk;
      d[i] = pd;
      j[i] = 3 * pk - 2 * pd;
    }
    return { k, d, j };
  });

  const macd = (fast, slow, signal) => memo(`macd:${fast}:${slow}:${signal}`, () => {
    const e1 = ema(fast);
    const e2 = ema(slow);
    const dif = blank();
    for (let i = 0; i < n; i += 1) {
      if (e1[i] != null && e2[i] != null) dif[i] = e1[i] - e2[i];
    }
    const dea = blank();
    const k = 2 / (signal + 1);
    let prev = null;
    for (let i = 0; i < n; i += 1) {
      if (dif[i] == null) continue;
      prev = prev == null ? dif[i] : dif[i] * k + prev * (1 - k);
      dea[i] = prev;
    }
    return { dif, dea };
  });

  return { n, close, high, low, sma, ema, rsi, atr, hh, ll, boll, macd, hlc3, rma, obv, vwap, cci, wpr, kdj };
}

/* ------------------------------------------------------------ 条件编译 */

function resolveArg(node, key, params, fallback) {
  const ref = node[`${key}Param`];
  if (typeof ref === 'string' && params && fin(params[ref])) return num(params[ref]);
  if (fin(node[key])) return num(node[key]);
  return fallback;
}

/** 把一个操作数编译成 (i) => number|null */
function compileOperand(node, series, params) {
  if (node == null) return null;
  const ind = node.ind;
  if (!INDICATORS[ind]) return null;
  const arg = (k, def) => resolveArg(node, k, params, def);
  const col = (arr) => (i) => (arr ? arr[i] : null);
  let fn = null;

  switch (ind) {
    case 'close': fn = (i) => series.close[i]; break;
    case 'open': fn = (i) => (series.close[i] != null ? (series._bars[i].o ?? series.close[i]) : null); break;
    case 'high': fn = (i) => series.high[i]; break;
    case 'low': fn = (i) => series.low[i]; break;
    case 'volume': fn = (i) => series._bars[i].v ?? 0; break;
    case 'hlc3': fn = (i) => series.hlc3[i]; break;
    case 'const': { const v = arg('value', 0); fn = () => v; break; }
    case 'sma': fn = col(series.sma(arg('len', 20))); break;
    case 'ema': fn = col(series.ema(arg('len', 20))); break;
    case 'rma': fn = col(series.rma(arg('len', 20))); break;
    case 'rsi': fn = col(series.rsi(arg('len', 14))); break;
    case 'atr': fn = col(series.atr(arg('len', 14))); break;
    case 'hh': fn = col(series.hh(arg('len', 20))); break;
    case 'll': fn = col(series.ll(arg('len', 20))); break;
    case 'boll_up': { const b = series.boll(arg('len', 20), arg('k', 2)); fn = (i) => b.up[i]; break; }
    case 'boll_mid': { const b = series.boll(arg('len', 20), 2); fn = (i) => b.mid[i]; break; }
    case 'boll_dn': { const b = series.boll(arg('len', 20), arg('k', 2)); fn = (i) => b.dn[i]; break; }
    case 'macd_dif': {
      const m = series.macd(arg('fast', 12), arg('slow', 26), arg('signal', 9));
      fn = (i) => m.dif[i];
      break;
    }
    case 'macd_dea': {
      const m = series.macd(arg('fast', 12), arg('slow', 26), arg('signal', 9));
      fn = (i) => m.dea[i];
      break;
    }
    case 'kdj_k': case 'kdj_d': case 'kdj_j': {
      const r = series.kdj(arg('len', 9), arg('smoothK', 3), arg('smoothD', 3));
      const key = ind === 'kdj_k' ? 'k' : (ind === 'kdj_d' ? 'd' : 'j');
      fn = col(r[key]);
      break;
    }
    case 'cci': fn = col(series.cci(arg('len', 20))); break;
    case 'wpr': fn = col(series.wpr(arg('len', 14))); break;
    case 'obv': fn = col(series.obv()); break;
    case 'vwap': fn = col(series.vwap()); break;
    default: return null;
  }

  // shift：读 i-shift 根之前的值。TWO 的「20 根前收盘」、以及各种「N 根前」比较都靠它。
  const sh = Math.max(0, Math.min(SHIFT_RANGE[1], Math.round(num(node.shift) || 0)));
  if (!sh) return fn;
  return (i) => (i - sh >= 0 ? fn(i - sh) : null);
}

/** 条件组：{ all: [...] } / { any: [...] } / 单条比较 {left,op,right} */
function compileGroup(group, series, params) {
  if (!group || typeof group !== 'object') return null;
  if (Array.isArray(group.all) || Array.isArray(group.any)) {
    const isAll = Array.isArray(group.all);
    const list = (isAll ? group.all : group.any)
      .map((c) => compileGroup(c, series, params)).filter(Boolean);
    if (!list.length) return null;
    return isAll ? (i) => list.every((fn) => fn(i)) : (i) => list.some((fn) => fn(i));
  }
  const L = compileOperand(group.left, series, params);
  const R = compileOperand(group.right, series, params);
  if (!L || !R) return null;
  const op = group.op;
  if (op === '>') return (i) => { const a = L(i); const b = R(i); return a != null && b != null && a > b; };
  if (op === '<') return (i) => { const a = L(i); const b = R(i); return a != null && b != null && a < b; };
  if (op === '>=') return (i) => { const a = L(i); const b = R(i); return a != null && b != null && a >= b; };
  if (op === '<=') return (i) => { const a = L(i); const b = R(i); return a != null && b != null && a <= b; };
  if (op === 'crossUp') {
    return (i) => {
      if (i < 1) return false;
      const a0 = L(i - 1); const b0 = R(i - 1); const a1 = L(i); const b1 = R(i);
      return a0 != null && b0 != null && a1 != null && b1 != null && a0 <= b0 && a1 > b1;
    };
  }
  if (op === 'crossDown') {
    return (i) => {
      if (i < 1) return false;
      const a0 = L(i - 1); const b0 = R(i - 1); const a1 = L(i); const b1 = R(i);
      return a0 != null && b0 != null && a1 != null && b1 != null && a0 >= b0 && a1 < b1;
    };
  }
  return null;
}

/* ------------------------------------------------------------ 回测引擎 */

/**
 * 单仓规则引擎（long only）。
 *   - 入场：条件在「已收盘的这根」成立 → 按该根收盘价市价买入（不含未来函数）。
 *   - 出场：止损 / 止盈用当根的 low/high 判触发，**成交价取挂单价**（跳空则取开盘价，
 *     不给更优价）；同根同时触发时止损优先（保守）。
 *   - 移动止损：按持仓期最高价回撤 trailPct 抬升止损，只升不降。
 *   - 信号出场：收盘价确认，按收盘价成交。
 */
export function runRuleStrategy(bars, params, spec, opts = {}) {
  const list = Array.isArray(bars) ? bars : [];
  const p = params && typeof params === 'object' ? params : {};
  const ex = (spec && spec.exit) || {};
  const sizing = (spec && spec.sizing) || {};
  const fee = fin(num(p.feePct)) ? clamp(num(p.feePct), 0, 5) / 100 : 0;
  const amount = fin(num(p.orderAmount)) ? Math.max(1, num(p.orderAmount))
    : (fin(num(sizing.amount)) ? Math.max(1, num(sizing.amount)) : 1000);
  // 风控优先取参数表（用户在面板里能直接改），缺省回落到规格里的原始值
  const slPct = fin(num(p.stopLossPct)) ? Math.max(0, num(p.stopLossPct)) : (fin(num(ex.stopLossPct)) ? Math.max(0, num(ex.stopLossPct)) : 0);
  const tpPct = fin(num(p.takeProfitPct)) ? Math.max(0, num(p.takeProfitPct)) : (fin(num(ex.takeProfitPct)) ? Math.max(0, num(ex.takeProfitPct)) : 0);
  const trailPct = fin(num(p.trailPct)) ? Math.max(0, num(p.trailPct)) : (fin(num(ex.trailPct)) ? Math.max(0, num(ex.trailPct)) : 0);
  const cooldown = Math.max(0, Math.round(num(p.cooldown) || 0));

  const out = {
    id: spec && spec.id ? spec.id : 'ai',
    params: p,
    marks: [],
    cycles: [],
    equity: [],
    openCycle: null,
    stats: {
      bars: list.length, barsUsed: 0, startTime: null,
      cycles: 0, wins: 0, losses: 0, winRate: 0,
      realizedPnl: 0, invested: 0, fees: 0, roi: 0,
      maxDrawdown: 0, maxDrawdownPct: 0, maxLayers: 0,
      buyCount: 0, sellCount: 0,
      openLayers: 0, openCost: 0, openAvg: null, openPnl: 0,
    },
  };
  const st = out.stats;
  if (list.length < 2) return out;

  const fromT = Number(opts.startTime);
  let startIdx = 0;
  if (Number.isFinite(fromT) && fromT > 0) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t < fromT) lo = mid + 1; else hi = mid;
    }
    startIdx = lo;
  }
  st.barsUsed = list.length - startIdx;
  st.startTime = startIdx < list.length ? list[startIdx].t : null;
  for (let k = 0; k < startIdx; k += 1) out.equity.push(0);

  const series = makeSeries(list, new Map());
  series._bars = list;
  const entryFn = compileGroup(spec && spec.entry, series, p);
  const exitFn = compileGroup(ex.signal, series, p);

  let pos = null;
  let realized = 0;
  let invested = 0;
  let feePaid = 0;
  let peak = 0;
  let maxDD = 0;
  let nextStart = startIdx;
  let cycleNo = 0;

  const sell = (i, price, label, bar) => {
    const gross = pos.qty * price;
    const sellFee = gross * fee;
    const pnl = gross - sellFee - pos.cost - pos.fees;
    out.marks.push({
      i, t: bar.t, type: 'sell', price, layer: 0, cycle: pos.cycle,
      amount: gross, qty: pos.qty, avg: pos.avg, pnl,
      roi: pos.cost > 0 ? (pnl / pos.cost) * 100 : 0, label,
    });
    out.cycles.push({
      cycle: pos.cycle, start: pos.start, end: i, layers: 1,
      cost: pos.cost, avg: pos.avg, price, pnl,
      roi: pos.cost > 0 ? (pnl / pos.cost) * 100 : 0,
      duration: i - pos.start + 1,
      result: pnl > 0 ? 'win' : (pnl < 0 ? 'loss' : 'flat'),
    });
    realized += pnl;
    feePaid += sellFee;
    st.cycles += 1;
    st.sellCount += 1;
    if (pnl > 0) st.wins += 1; else st.losses += 1;
    pos = null;
    nextStart = i + 1 + cooldown;
  };

  for (let i = startIdx; i < list.length; i += 1) {
    const bar = list[i];
    const price = Number(bar && bar.c);
    const valid = Number.isFinite(price) && price > 0;

    if (valid && !pos && i >= nextStart && entryFn && entryFn(i)) {
      const qty = amount / price;
      pos = {
        cycle: ++cycleNo, start: i, qty, cost: amount,
        fees: amount * fee, avg: price, peak: price, sl: 0, tp: 0,
      };
      if (slPct > 0) pos.sl = price * (1 - slPct / 100);
      if (tpPct > 0) pos.tp = price * (1 + tpPct / 100);
      invested += amount;
      feePaid += pos.fees;
      st.buyCount += 1;
      st.maxLayers = 1;
      out.marks.push({
        i, t: bar.t, type: 'buy', price, layer: 1, cycle: pos.cycle,
        amount, qty, avg: price, label: '入场',
      });
    } else if (valid && pos) {
      const hi = Number.isFinite(bar.h) ? bar.h : price;
      const lo = Number.isFinite(bar.l) ? bar.l : price;
      const open = Number.isFinite(bar.o) ? bar.o : price;
      if (pos.sl > 0 && lo <= pos.sl) {
        sell(i, Math.min(open, pos.sl), '止损', bar);
      } else if (pos.tp > 0 && hi >= pos.tp) {
        sell(i, Math.max(open, pos.tp), '止盈', bar);
      } else {
        if (trailPct > 0) {
          if (hi > pos.peak) pos.peak = hi;
          const nextSl = pos.peak * (1 - trailPct / 100);
          if (nextSl > pos.sl) pos.sl = nextSl;
        }
        if (pos && exitFn && exitFn(i)) sell(i, price, '离场', bar);
      }
    }

    let eq = realized;
    if (pos && valid) eq += pos.qty * price * (1 - fee) - pos.cost - pos.fees;
    out.equity.push(eq);
    if (eq > peak) peak = eq;
    if (peak - eq > maxDD) maxDD = peak - eq;
  }

  if (pos) {
    const lastIdx = list.length - 1;
    const lastPrice = Number(list[lastIdx] && list[lastIdx].c);
    const px = Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : pos.avg;
    const floatPnl = pos.qty * px * (1 - fee) - pos.cost - pos.fees;
    out.openCycle = {
      cycle: pos.cycle, start: pos.start, end: lastIdx, layers: 1,
      cost: pos.cost, avg: pos.avg, price: px, pnl: floatPnl, unrealized: true,
    };
    st.openLayers = 1;
    st.openCost = pos.cost;
    st.openAvg = pos.avg;
    st.openPnl = floatPnl;
  }

  st.realizedPnl = realized;
  st.invested = invested;
  st.fees = feePaid;
  st.roi = invested > 0 ? (realized / invested) * 100 : 0;
  st.winRate = st.cycles > 0 ? (st.wins / st.cycles) * 100 : 0;
  st.maxDrawdown = maxDD;
  st.maxDrawdownPct = invested > 0 ? (maxDD / invested) * 100 : 0;
  return out;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/* ------------------------------------------------------------ 校验 */

const isPlain = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

function pushErr(errors, path, msg) { errors.push(`${path}: ${msg}`); }

function validateOperand(node, path, paramMap, errors, depth) {
  if (!isPlain(node)) { pushErr(errors, path, '操作数必须是对象'); return; }
  if (depth > MAX_DEPTH) { pushErr(errors, path, '条件嵌套过深'); return; }
  const ind = node.ind;
  if (!INDICATORS[ind]) {
    // 把可用指标一起写进错误：模型重试时能直接改对，而不是再猜一次
    pushErr(errors, path, `未知指标 ${String(ind)}；可用：${Object.keys(INDICATORS).join(' / ')}`);
    return;
  }
  if (node.shift !== undefined) {
    const sh = num(node.shift);
    if (!fin(sh) || sh < SHIFT_RANGE[0] || sh > SHIFT_RANGE[1]) {
      pushErr(errors, `${path}.shift`, `shift 需在 ${SHIFT_RANGE[0]}~${SHIFT_RANGE[1]}`);
    }
  }
  for (const k of INDICATORS[ind].args) {
    const ref = node[`${k}Param`];
    if (ref !== undefined) {
      if (!paramMap.has(ref)) pushErr(errors, `${path}.${k}`, `参数 ${String(ref)} 未定义`);
      continue;
    }
    if (node[k] === undefined) {
      // const.value 允许 0，用 hasOwn 判存在
      if (!(k === 'value' && Object.prototype.hasOwnProperty.call(node, 'value'))) {
        // k / signal / smoothK / smoothD 都有默认值，缺省不算错
        if (k === 'k' || k === 'signal' || k === 'smoothK' || k === 'smoothD') continue;
        pushErr(errors, `${path}.${k}`, '缺少数值');
        continue;
      }
    }
    const v = num(node[k]);
    if (!fin(v)) { pushErr(errors, `${path}.${k}`, '必须是有限数值'); continue; }
    const range = ARG_RANGE[k];
    if (range && (v < range[0] || v > range[1])) {
      pushErr(errors, `${path}.${k}`, `${k} 需在 ${range[0]}~${range[1]}（当前 ${v}）`);
    }
  }
}

function validateGroup(group, path, paramMap, errors, depth, counter) {
  if (!isPlain(group)) { pushErr(errors, path, '条件组必须是对象'); return; }
  if (depth > MAX_DEPTH) { pushErr(errors, path, '条件嵌套过深（最多 3 层）'); return; }
  const arr = Array.isArray(group.all) ? group.all : Array.isArray(group.any) ? group.any : null;
  if (arr) {
    if (!arr.length) { pushErr(errors, path, '条件组不能为空'); return; }
    if (arr.length > MAX_CONDITIONS) pushErr(errors, path, `单组条件不超过 ${MAX_CONDITIONS} 条`);
    arr.forEach((c, k) => validateGroup(c, `${path}.${k}`, paramMap, errors, depth + 1, counter));
    return;
  }
  counter.n += 1;
  const op = group.op;
  if (!OPERATORS.includes(op)) { pushErr(errors, `${path}.op`, `未知算子 ${String(op)}`); return; }
  validateOperand(group.left, `${path}.left`, paramMap, errors, depth);
  validateOperand(group.right, `${path}.right`, paramMap, errors, depth);
}

const PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,15}$/;

function normalizeParams(raw, errors) {
  const out = [];
  const seen = new Set();
  const arr = Array.isArray(raw) ? raw : [];
  for (const [idx, it] of arr.entries()) {
    if (!isPlain(it)) { pushErr(errors, `params.${idx}`, '必须是对象'); continue; }
    const key = String(it.key || '');
    if (!PARAM_KEY_RE.test(key)) { pushErr(errors, `params.${idx}.key`, '参数名需为字母开头的标识符（≤16）'); continue; }
    if (seen.has(key)) { pushErr(errors, `params.${idx}.key`, `参数 ${key} 重复`); continue; }
    seen.add(key);
    const value = num(it.value);
    if (!fin(value)) { pushErr(errors, `params.${key}.value`, '必须是有限数值'); continue; }
    const min = fin(num(it.min)) ? num(it.min) : -1e12;
    const max = fin(num(it.max)) ? num(it.max) : 1e12;
    if (!(max > min)) { pushErr(errors, `params.${key}`, 'max 必须大于 min'); continue; }
    if (value < min || value > max) { pushErr(errors, `params.${key}.value`, `建议值 ${value} 超出 ${min}~${max}`); continue; }
    out.push({
      key,
      label: String(it.label || key).slice(0, 16),
      value,
      min, max,
      step: fin(num(it.step)) && num(it.step) > 0 ? num(it.step) : 1,
      unit: String(it.unit || '').slice(0, 6),
      reason: String(it.reason || '').slice(0, 160),
    });
  }
  return out;
}

/**
 * 校验并归一化模型输出。
 * @returns {{ok:boolean, spec:object|null, errors:string[], warnings:string[]}}
 */
export function validateSpec(raw, ctx = {}) {
  const errors = [];
  const warnings = [];
  if (!isPlain(raw)) {
    return { ok: false, spec: null, errors: ['根节点必须是 JSON 对象'], warnings };
  }

  const engine = raw.engine === 'ladder' ? 'ladder' : 'rules';
  const side = String(raw.side || 'long').toLowerCase();
  if (side !== 'long') warnings.push(`当前仅支持做多，已忽略 side=${side}`);
  const type = STRATEGY_TYPES.includes(raw.type) ? raw.type : 'other';
  const name = String(raw.name || '').trim().slice(0, 24) || 'AI 策略';

  const params = normalizeParams(raw.params, errors);
  const paramMap = new Map(params.map((p) => [p.key, p]));

  let spec = {
    version: SPEC_VERSION,
    name,
    type,
    engine,
    side: 'long',
    timeframe: String(raw.timeframe || ctx.interval || '').slice(0, 8),
    summary: String(raw.summary || raw.reasoning || '').slice(0, 240),
    reasoning: String(raw.reasoning || '').slice(0, 600),
    confidence: fin(num(raw.confidence)) ? clamp(num(raw.confidence), 0, 1) : null,
    entry: null,
    exit: {},
    sizing: { mode: 'fixed', amount: 1000 },
    params,
    levels: null,
    warnings: [],
  };

  if (engine === 'ladder') {
    const need = ['baseOrder', 'addOrder', 'dropPct', 'multiplier', 'takeProfitPct', 'maxLayers', 'feePct', 'cooldown'];
    for (const k of need) {
      if (!paramMap.has(k)) pushErr(errors, 'params', `阶梯策略缺少参数 ${k}`);
    }
    if (paramMap.has('maxLayers') && num(paramMap.get('maxLayers').value) < 1) {
      pushErr(errors, 'params.maxLayers', '层数至少 1');
    }
  } else {
    if (!isPlain(raw.entry)) pushErr(errors, 'entry', '缺少入场条件');
    else {
      const counter = { n: 0 };
      validateGroup(raw.entry, 'entry', paramMap, errors, 0, counter);
      if (!counter.n) pushErr(errors, 'entry', '入场条件为空');
    }
    const ex = isPlain(raw.exit) ? raw.exit : {};
    const sl = num(ex.stopLossPct);
    const tp = num(ex.takeProfitPct);
    const tr = num(ex.trailPct);
    const hasSignal = isPlain(ex.signal);
    // 0 表示「关闭这一项」（参数表里也允许 0），不算错误
    if (fin(sl) && sl !== 0) {
      if (sl < 0 || sl > 50) pushErr(errors, 'exit.stopLossPct', '止损需在 0~50%');
      else spec.exit.stopLossPct = sl;
    }
    if (fin(tp) && tp !== 0) {
      if (tp < 0 || tp > 200) pushErr(errors, 'exit.takeProfitPct', '止盈需在 0~200%');
      else spec.exit.takeProfitPct = tp;
    }
    if (fin(tr) && tr > 0) {
      if (tr > 50) pushErr(errors, 'exit.trailPct', '移动止损需在 0~50%');
      else spec.exit.trailPct = tr;
    }
    if (hasSignal) {
      const counter = { n: 0 };
      validateGroup(ex.signal, 'exit.signal', paramMap, errors, 0, counter);
      if (counter.n) spec.exit.signal = ex.signal;
    }
    const hasSl = fin(sl) && sl > 0;
    const hasTp = fin(tp) && tp > 0;
    if (!hasSl && !hasTp && !spec.exit.signal) {
      pushErr(errors, 'exit', '至少需要止损 / 止盈 / 出场条件之一');
    }
    spec.entry = raw.entry;
    const amt = num(raw.sizing && raw.sizing.amount);
    if (fin(amt) && amt >= 1) spec.sizing = { mode: 'fixed', amount: amt };
    else warnings.push('未给出单次金额，按 1000 计');

    // 风控与资金参数补进参数表：面板里能直接改，且每条都带模型给的理由
    const ensure = (key, label, value, min, max, step, unit, reason) => {
      if (paramMap.has(key)) return;
      const item = {
        key, label, value: clamp(num(value) || 0, min, max),
        min, max, step, unit, reason,
      };
      params.push(item);
      paramMap.set(key, item);
    };
    ensure('orderAmount', '单次金额', spec.sizing.amount, 1, 1e9, 10, 'USDT', '每次入场买入的名义金额');
    ensure('stopLossPct', '止损', fin(sl) ? sl : 0, 0, 50, 0.1, '%', '入场价下方多少百分比离场，0＝不设');
    ensure('takeProfitPct', '止盈', fin(tp) ? tp : 0, 0, 200, 0.1, '%', '入场价上方多少百分比止盈，0＝不设');
    ensure('trailPct', '移动止损', fin(tr) ? tr : 0, 0, 50, 0.1, '%', '自持仓最高价回撤多少离场，0＝关闭');
    ensure('feePct', '手续费', 0.05, 0, 5, 0.01, '%', '买入与卖出各按成交额收取一次');
    ensure('cooldown', '平仓间隔', 0, 0, 100, 1, '根', '平仓后隔几根 K 线再开新仓');

    if (spec.exit.stopLossPct && spec.exit.takeProfitPct
      && spec.exit.takeProfitPct < spec.exit.stopLossPct * 0.5) {
      warnings.push('止盈幅度明显小于止损，盈亏比偏低，请复核');
    }
  }

  if (isPlain(raw.levels)) {
    const s = Array.isArray(raw.levels.support) ? raw.levels.support.map(num).filter(fin) : [];
    const r = Array.isArray(raw.levels.resistance) ? raw.levels.resistance.map(num).filter(fin) : [];
    if (s.length || r.length) spec.levels = { support: s.slice(0, 3), resistance: r.slice(0, 3) };
  }

  if (errors.length) return { ok: false, spec: null, errors, warnings };
  spec.warnings = warnings;
  return { ok: true, spec, errors, warnings };
}

/* ------------------------------------------------------------ 编译 / 描述 */

/** 稳定短哈希：同一份规格永远得到同一个 id，重启后 localStorage 里的选择还能对上 */
export function hashSpec(spec) {
  const s = JSON.stringify(spec);
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 规格 → strategies.js 可注册的定义（params 用 value 作默认值） */
export function specToStrategy(spec) {
  const id = `ai:${hashSpec(spec)}`;
  const withId = Object.assign({}, spec, { id });
  const run = (bars, params, opts) => runRuleStrategy(bars, params, withId, opts);
  const params = (spec.params || []).map((p) => ({
    key: p.key, label: p.label, def: p.value,
    min: p.min, max: p.max, step: p.step, unit: p.unit,
    hint: p.reason || '',
  }));
  const typeLabel = {
    trend: '趋势', mean_reversion: '均值回归', breakout: '突破',
    grid: '网格', dca: '定投补仓', momentum: '动量', other: '自定义',
  }[spec.type] || '自定义';
  return {
    id,
    name: spec.name,
    short: `${typeLabel} · AI 生成`,
    desc: spec.summary || spec.reasoning || '由本机大模型解析自然语言生成。',
    params,
    run,
    ai: true,
    spec: withId,
  };
}

const fmtNum = (v, d = 2) => {
  if (!Number.isFinite(v)) return '--';
  const a = Math.abs(v);
  return a >= 1000 ? v.toFixed(0) : v.toFixed(d);
};

const OPERAND_TEXT = {
  close: '收盘价', open: '开盘价', high: '最高价', low: '最低价', volume: '成交量',
  hlc3: '典型价', obv: 'OBV', vwap: 'VWAP',
};

function operandText(node, paramLabel) {
  if (!isPlain(node)) return '?';
  const ind = node.ind;
  const shift = Math.round(num(node.shift) || 0);
  const suffix = shift > 0 ? `[${shift} 根前]` : '';
  const pick = (k, def) => {
    const ref = node[`${k}Param`];
    if (typeof ref === 'string' && paramLabel.has(ref)) return paramLabel.get(ref);
    return fmtNum(num(node[k] ?? def), 0);
  };
  if (ind === 'const') return fmtNum(num(node.value));
  let body = OPERAND_TEXT[ind];
  if (!body) {
    switch (ind) {
      case 'sma': body = `SMA(${pick('len', 20)})`; break;
      case 'ema': body = `EMA(${pick('len', 20)})`; break;
      case 'rma': body = `RMA(${pick('len', 20)})`; break;
      case 'rsi': body = `RSI(${pick('len', 14)})`; break;
      case 'atr': body = `ATR(${pick('len', 14)})`; break;
      case 'hh': body = `HH(${pick('len', 20)})`; break;
      case 'll': body = `LL(${pick('len', 20)})`; break;
      case 'boll_up': body = `BOLL上轨(${pick('len', 20)},${pick('k', 2)})`; break;
      case 'boll_mid': body = `BOLL中轨(${pick('len', 20)})`; break;
      case 'boll_dn': body = `BOLL下轨(${pick('len', 20)},${pick('k', 2)})`; break;
      case 'macd_dif': body = `MACD-DIF(${pick('fast', 12)},${pick('slow', 26)},${pick('signal', 9)})`; break;
      case 'macd_dea': body = `MACD-DEA(${pick('fast', 12)},${pick('slow', 26)},${pick('signal', 9)})`; break;
      case 'kdj_k': body = `KDJ-K(${pick('len', 9)},${pick('smoothK', 3)},${pick('smoothD', 3)})`; break;
      case 'kdj_d': body = `KDJ-D(${pick('len', 9)},${pick('smoothK', 3)},${pick('smoothD', 3)})`; break;
      case 'kdj_j': body = `KDJ-J(${pick('len', 9)},${pick('smoothK', 3)},${pick('smoothD', 3)})`; break;
      case 'cci': body = `CCI(${pick('len', 20)})`; break;
      case 'wpr': body = `W%R(${pick('len', 14)})`; break;
      default: body = String(ind || '?');
    }
  }
  return body + suffix;
}

const OP_TEXT = {
  '>': '大于', '<': '小于', '>=': '不低于', '<=': '不高于',
  crossUp: '上穿', crossDown: '下穿',
};

/** 条件组 → 中文规则文本（面板里展示的「可执行策略代码」） */
export function describeGroup(group, paramLabel, depth = 0) {
  if (!isPlain(group)) return '';
  if (Array.isArray(group.all) || Array.isArray(group.any)) {
    const join = Array.isArray(group.all) ? ' 且 ' : ' 或 ';
    const parts = (group.all || group.any)
      .map((g) => describeGroup(g, paramLabel, depth + 1)).filter(Boolean);
    const body = parts.join(join);
    return depth > 0 && parts.length > 1 ? `(${body})` : body;
  }
  return `${operandText(group.left, paramLabel)} ${OP_TEXT[group.op] || group.op} ${operandText(group.right, paramLabel)}`;
}

/** 完整规则文本；ladder 引擎走另一套（复用马丁格尔口径） */
export function describeSpec(spec) {
  if (!spec) return '';
  const paramLabel = new Map((spec.params || []).map((p) => [p.key, p.label]));
  const pv = (k, d) => {
    const p = (spec.params || []).find((x) => x.key === k);
    return p && Number.isFinite(Number(p.value)) ? Number(p.value) : d;
  };
  const lines = [];
  if (spec.engine === 'ladder') {
    const v = pv;
    lines.push(`首单 ${fmtNum(v('baseOrder', 1000), 0)}，价格每跌 ${v('dropPct', 3)}% 加仓`
      + `（第 2 档 ${fmtNum(v('addOrder', 2000), 0)}，之后 ×${v('multiplier', 2)}），最多 ${v('maxLayers', 6)} 层`);
    lines.push(`含费保本价上方 ${v('takeProfitPct', 2)}% 全部止盈；平仓后隔 ${v('cooldown', 1)} 根再开新一轮`);
    return lines.join('\n');
  }
  lines.push(`当 ${describeGroup(spec.entry, paramLabel) || '(未定义)'} 时，市价买入 ${fmtNum(pv('orderAmount', spec.sizing.amount), 0)}`);
  const risk = [];
  const sl = pv('stopLossPct', spec.exit.stopLossPct);
  const tp = pv('takeProfitPct', spec.exit.takeProfitPct);
  const tr = pv('trailPct', spec.exit.trailPct);
  if (sl > 0) risk.push(`止损 ${sl}%`);
  if (tp > 0) risk.push(`止盈 ${tp}%`);
  if (tr > 0) risk.push(`移动止损回撤 ${tr}%`);
  if (risk.length) lines.push(risk.join(' · ') + '（成交价取挂单价，跳空按开盘价）');
  if (spec.exit.signal) lines.push(`出场条件：${describeGroup(spec.exit.signal, paramLabel)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------ 关键点位 */

const KINDS = ['entry', 'exit', 'stop', 'target', 'support', 'resistance'];

export const LEVEL_LABEL = {
  entry: '入场', exit: '出场', stop: '止损', target: '止盈',
  support: '支撑', resistance: '阻力',
};

/** 分形摆动点：最近 window 根内、左右各 2 根的极值 */
function swings(bars, window = 120, span = 2) {
  const n = bars.length;
  const highs = [];
  const lows = [];
  const from = Math.max(span, n - window);
  for (let i = from; i < n - span; i += 1) {
    let isH = true;
    let isL = true;
    for (let j = i - span; j <= i + span; j += 1) {
      if (j === i) continue;
      if (bars[j].h >= bars[i].h) isH = false;
      if (bars[j].l <= bars[i].l) isL = false;
    }
    if (isH) highs.push(bars[i].h);
    if (isL) lows.push(bars[i].l);
  }
  return { highs, lows };
}

/**
 * 策略关键点位 → 图上可画的横线。
 * 数值来源优先级：回测实际成交价 > 规格百分比 > 用户/模型给的绝对价 > 本地摆动点。
 * 这样线永远贴合这只标的的真实价格，不会出现「模型瞎报一个 68000」。
 */
export function levelList(spec, params, bars, result) {
  const out = [];
  const list = Array.isArray(bars) ? bars : [];
  if (!spec || !list.length) return out;
  const close = Number(list[list.length - 1].c);
  if (!Number.isFinite(close) || close <= 0) return out;

  const pv = (k, d) => {
    const v = num(params && params[k]);
    return Number.isFinite(v) ? v : d;
  };
  // 参照价只看「当前是否持仓」：
  //   · 持仓中 → 持仓均价，止损/止盈就是这一轮真实的挂单价；
  //   · 空仓   → 现价，相当于「此刻进场的话，风控线画在哪」。
  // 不能用最后一笔已平仓的买入：它可能在几十根之前、离现价十几个百分点，
  // 既不是有效挂单，还会把止损画到现价上方、把价格轴整个拉扁。
  const openAvg = result && result.openCycle && Number.isFinite(result.openCycle.avg)
    ? result.openCycle.avg : null;
  let entry = openAvg != null ? openAvg : close;
  // 极端浮亏（现货深套 / 跳空）时也不拿它当参照：超过 25% 一律回落到现价
  if (!Number.isFinite(entry) || Math.abs(entry - close) / close > 0.25) entry = close;

  if (spec.engine === 'rules') {
    out.push({ kind: 'entry', price: entry, label: LEVEL_LABEL.entry });
    const sl = pv('stopLossPct', spec.exit && spec.exit.stopLossPct);
    const tp = pv('takeProfitPct', spec.exit && spec.exit.takeProfitPct);
    if (sl > 0) {
      out.push({ kind: 'stop', price: entry * (1 - sl / 100), label: `${LEVEL_LABEL.stop} -${sl}%` });
    }
    if (tp > 0) {
      out.push({ kind: 'target', price: entry * (1 + tp / 100), label: `${LEVEL_LABEL.target} +${tp}%` });
    }
  } else {
    // 阶梯策略：首单 / 最近一档加仓 / 止盈
    const p = params || {};
    out.push({ kind: 'entry', price: entry, label: LEVEL_LABEL.entry });
    const drop = num(p.dropPct);
    if (fin(drop) && drop > 0) {
      out.push({ kind: 'support', price: entry * (1 - drop / 100), label: `第 2 档 -${drop}%` });
    }
    const tp = num(p.takeProfitPct);
    const fee = (fin(num(p.feePct)) ? num(p.feePct) : 0) / 100;
    if (fin(tp) && tp > 0) {
      const be = entry * (1 + fee) / (1 - fee);
      out.push({ kind: 'target', price: be * (1 + tp / 100), label: `${LEVEL_LABEL.target} +${tp}%` });
    }
  }

  // 支撑 / 阻力：本地摆动点 + 模型给的绝对价（只取现价 ±25% 内的）。
  // 取最靠近现价的各 2 条，且彼此至少差 1.2% —— 否则两条线挤在一起，
  // 左端标签会叠字（截图里出现过两个「支撑」糊成一团）。
  const { highs, lows } = swings(list, 120, 2);
  const pick = (arr, above) => arr
    .filter((v) => Number.isFinite(v) && (above ? v > close * 1.001 : v < close * 0.999))
    .sort((a, b) => (above ? a - b : b - a));
  const resRaw = pick(highs, true);
  const supRaw = pick(lows, false);
  const modelRes = (spec.levels && spec.levels.resistance) || [];
  const modelSup = (spec.levels && spec.levels.support) || [];
  for (const v of modelRes) if (v > close * 0.75 && v < close * 1.25) resRaw.push(v);
  for (const v of modelSup) if (v > close * 0.75 && v < close * 1.25) supRaw.push(v);
  const spread = (arr) => {
    const kept = [];
    for (const v of arr.sort((a, b) => Math.abs(a - close) - Math.abs(b - close))) {
      if (!kept.some((x) => Math.abs(x - v) / v < 0.012)) kept.push(v);
      if (kept.length >= 2) break;
    }
    return kept;
  };
  for (const v of spread(supRaw)) out.push({ kind: 'support', price: v, label: LEVEL_LABEL.support });
  for (const v of spread(resRaw)) out.push({ kind: 'resistance', price: v, label: LEVEL_LABEL.resistance });

  // 去重 + 只保留可画的正价位
  const seen = [];
  return out.filter((l) => {
    if (!Number.isFinite(l.price) || l.price <= 0) return false;
    if (seen.some((v) => Math.abs(v - l.price) / l.price < 0.0015)) return false;
    seen.push(l.price);
    return true;
  }).filter((l) => KINDS.includes(l.kind));
}

/* ------------------------------------------------------------ 模型输出解析 */

/** 从模型回复里抠出 JSON：容忍 ```json 围栏、前后解释文字 */
export function parseModelJson(text) {
  if (typeof text !== 'string') return { ok: false, error: '响应为空' };
  let s = text.trim();
  if (!s) return { ok: false, error: '响应为空' };
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(s);
  if (fence) s = fence[1].trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return { ok: false, error: '响应里没有 JSON 对象' };
  const body = s.slice(a, b + 1);
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (err) {
    // 常见毛病：尾逗号、中文引号
    const fixed = body
      .replace(/[，,]\s*([}\]])/g, '$1')
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'");
    try { return { ok: true, value: JSON.parse(fixed), repaired: true }; }
    catch (e2) { return { ok: false, error: `JSON 解析失败：${e2.message}` }; }
  }
}
