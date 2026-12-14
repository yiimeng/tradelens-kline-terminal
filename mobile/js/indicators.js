/* 指标库（纯函数）
 *
 * 与桌面版 src/js/indicators.js 同口径：EMA/RMA 用 SMA 播种、标准差取总体口径。
 * 这里只保留「从 K 线本身算得出来」的指标 —— 恐惧贪婪、最大痛点、ETF 资金流
 * 这类要外部数据的，在移动端没有意义（也要额外代理），不纳入。
 */

const nn = (v) => v !== null && v !== undefined && Number.isFinite(v);
const closes = (bars) => bars.map((b) => b.c);

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  if (!(n >= 1)) return out;
  let sum = 0;
  let valid = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (nn(v)) { sum += v; valid += 1; }
    if (i >= n) {
      const old = values[i - n];
      if (nn(old)) { sum -= old; valid -= 1; }
    }
    if (i >= n - 1 && valid === n) out[i] = sum / n;
  }
  return out;
}

export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (!(n >= 1)) return out;
  const k = 2 / (n + 1);
  let sum = 0;
  let cnt = 0;
  let prev = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!nn(v)) continue;
    if (prev === null) {
      sum += v;
      cnt += 1;
      if (cnt === n) { prev = sum / n; out[i] = prev; }
      continue;
    }
    prev = v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder 平滑（RMA），RSI/ATR 用 */
export function rma(values, n) {
  const out = new Array(values.length).fill(null);
  if (!(n >= 1)) return out;
  let sum = 0;
  let cnt = 0;
  let prev = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!nn(v)) continue;
    if (prev === null) {
      sum += v;
      cnt += 1;
      if (cnt === n) { prev = sum / n; out[i] = prev; }
      continue;
    }
    prev = (prev * (n - 1) + v) / n;
    out[i] = prev;
  }
  return out;
}

function stdev(values, n) {
  const out = new Array(values.length).fill(null);
  if (!(n >= 1)) return out;
  for (let i = n - 1; i < values.length; i += 1) {
    let sum = 0;
    let ok = true;
    for (let j = i - n + 1; j <= i; j += 1) {
      if (!nn(values[j])) { ok = false; break; }
      sum += values[j];
    }
    if (!ok) continue;
    const mean = sum / n;
    let acc = 0;
    for (let j = i - n + 1; j <= i; j += 1) acc += (values[j] - mean) ** 2;
    out[i] = Math.sqrt(acc / n);
  }
  return out;
}

export function bollinger(bars, length, mult) {
  const src = closes(bars);
  const mid = sma(src, length);
  const sd = stdev(src, length);
  const upper = mid.map((m, i) => (nn(m) && nn(sd[i]) ? m + mult * sd[i] : null));
  const lower = mid.map((m, i) => (nn(m) && nn(sd[i]) ? m - mult * sd[i] : null));
  return { mid, upper, lower };
}

export function macdSeries(bars, fast = 12, slow = 26, signal = 9) {
  const src = closes(bars);
  const ef = ema(src, fast);
  const es = ema(src, slow);
  const line = src.map((_, i) => (nn(ef[i]) && nn(es[i]) ? ef[i] - es[i] : null));
  const sig = ema(line, signal);
  const hist = line.map((v, i) => (nn(v) && nn(sig[i]) ? v - sig[i] : null));
  return { line, sig, hist };
}

export function rsiSeries(bars, length = 14) {
  const src = closes(bars);
  const gains = new Array(src.length).fill(null);
  const losses = new Array(src.length).fill(null);
  for (let i = 1; i < src.length; i += 1) {
    const d = src[i] - src[i - 1];
    gains[i] = d > 0 ? d : 0;
    losses[i] = d < 0 ? -d : 0;
  }
  const ag = rma(gains, length);
  const al = rma(losses, length);
  return src.map((_, i) => {
    if (!nn(ag[i]) || !nn(al[i])) return null;
    if (al[i] === 0) return 100;
    const rs = ag[i] / al[i];
    return 100 - 100 / (1 + rs);
  });
}

export function kdjSeries(bars, length = 9, m1 = 3, m2 = 3) {
  const k = new Array(bars.length).fill(null);
  const d = new Array(bars.length).fill(null);
  const j = new Array(bars.length).fill(null);
  let pk = 50;
  let pd = 50;
  for (let i = 0; i < bars.length; i += 1) {
    if (i < length - 1) continue;
    let hh = -Infinity;
    let ll = Infinity;
    for (let x = i - length + 1; x <= i; x += 1) {
      if (bars[x].h > hh) hh = bars[x].h;
      if (bars[x].l < ll) ll = bars[x].l;
    }
    const rsv = hh === ll ? 50 : ((bars[i].c - ll) / (hh - ll)) * 100;
    pk = (pk * (m1 - 1) + rsv) / m1;
    pd = (pd * (m2 - 1) + pk) / m2;
    k[i] = pk;
    d[i] = pd;
    j[i] = 3 * pk - 2 * pd;
  }
  return { k, d, j };
}

export function atrSeries(bars, length = 14) {
  const tr = bars.map((b, i) => {
    if (i === 0) return b.h - b.l;
    const pc = bars[i - 1].c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  return rma(tr, length);
}

export function vwapSeries(bars) {
  let pv = 0;
  let vv = 0;
  return bars.map((b) => {
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v;
    vv += b.v;
    return vv > 0 ? pv / vv : null;
  });
}

/**
 * 可视区间成交量分布（VRVP）。
 * 口径同桌面版：可见 K 线按价格切格，成交量在 [low, high] 覆盖的格内均摊；
 * delta 时按收盘价在格内的相对位置拆买卖。没有成交量的 bar 直接跳过。
 */
export function volumeProfile(bars, { rows = 100, log = false, quote = false, delta = false } = {}) {
  if (!Array.isArray(bars) || !bars.length) return null;
  let gmin = Infinity;
  let gmax = -Infinity;
  for (const b of bars) {
    if (!b) continue;
    if (b.l < gmin) gmin = b.l;
    if (b.h > gmax) gmax = b.h;
  }
  if (!Number.isFinite(gmin) || !Number.isFinite(gmax) || !(gmax > gmin)) return null;

  const useLog = Boolean(log) && gmin > 0;
  const lmin = useLog ? Math.log10(gmin) : gmin;
  const lmax = useLog ? Math.log10(gmax) : gmax;
  const step = (lmax - lmin) / rows;
  if (!(step > 0)) return null;

  const priceAt = (k) => (useLog ? 10 ** (lmin + k * step) : lmin + k * step);
  const binOf = (price) => {
    const raw = useLog ? Math.log10(Math.max(1e-12, price)) : price;
    let k = Math.floor((raw - lmin) / step);
    if (k < 0) k = 0;
    if (k >= rows) k = rows - 1;
    return k;
  };

  const total = new Array(rows).fill(0);
  const buy = new Array(rows).fill(0);
  const sell = new Array(rows).fill(0);

  for (const b of bars) {
    if (!b) continue;
    const tp = (b.h + b.l + b.c) / 3;
    let v = b.v;
    if (!(v > 0)) continue;
    if (quote) v *= tp;
    if (!(v > 0) || !Number.isFinite(v)) continue;

    const lo = Math.min(b.l, b.h);
    const hi = Math.max(b.l, b.h);
    const k1 = binOf(lo);
    const k2 = binOf(hi);
    const span = k2 - k1 + 1;
    const each = v / span;
    const upRatio = hi > lo ? (b.c - lo) / (hi - lo) : 0.5;
    for (let k = k1; k <= k2; k += 1) {
      total[k] += each;
      if (delta) {
        // 收盘在格内的相对位置：越靠上算买得越多
        const pos = (k - k1 + 0.5) / span;
        const w = Math.max(0, Math.min(1, upRatio - pos + 0.5));
        buy[k] += each * w;
        sell[k] += each * (1 - w);
      }
    }
  }

  let mx = 0;
  let poc = 0;
  for (let k = 0; k < rows; k += 1) {
    if (total[k] > mx) { mx = total[k]; poc = k; }
  }
  // 价值区：从 POC 向两侧扩张，累计到 70%
  const target = mx > 0 ? total.reduce((a, b) => a + b, 0) * 0.7 : 0;
  let acc = total[poc] || 0;
  let lo = poc;
  let hi = poc;
  while (acc < target && (lo > 0 || hi < rows - 1)) {
    const down = lo > 0 ? total[lo - 1] : -1;
    const up = hi < rows - 1 ? total[hi + 1] : -1;
    if (up >= down) { hi += 1; acc += Math.max(0, up); } else { lo -= 1; acc += Math.max(0, down); }
  }

  return {
    rows,
    log: useLog,
    lmin,
    lmax,
    step,
    total,
    buy,
    sell,
    mx,
    poc,
    pocPrice: priceAt(poc + 0.5),
    vaHigh: priceAt(hi + 1),
    vaLow: priceAt(lo),
    priceAt,
  };
}

/* ---------------- 指标注册表 ---------------- */

export const PALETTE = ['#f0b90b', '#e1567c', '#3b82f6', '#8b5cf6', '#14b8a6', '#f97316', '#22d3ee'];

const P = (k, label, def, min, max, step = 1) => ({ k, label, def, min, max, step });

export const IND = {
  MA: {
    name: 'MA',
    desc: '简单移动平均',
    pane: 'main',
    params: [P('length', '周期', 20, 2, 400)],
    label: (p) => `MA${p.length}`,
    compute: (bars, p) => [{ type: 'line', label: `MA${p.length}`, values: sma(closes(bars), p.length), width: 1.4 }],
  },
  EMA: {
    name: 'EMA',
    desc: '指数移动平均',
    pane: 'main',
    params: [P('length', '周期', 50, 2, 400)],
    label: (p) => `EMA${p.length}`,
    compute: (bars, p) => [{ type: 'line', label: `EMA${p.length}`, values: ema(closes(bars), p.length), width: 1.4 }],
  },
  BOLL: {
    name: 'BOLL',
    desc: '布林带',
    pane: 'main',
    params: [P('length', '周期', 20, 2, 200), P('mult', '倍数', 2, 0.5, 5, 0.1)],
    label: (p) => `BOLL(${p.length},${p.mult})`,
    compute: (bars, p) => {
      const { mid, upper, lower } = bollinger(bars, p.length, p.mult);
      return [
        { type: 'band', upper, lower, alpha: 0.07, color: '#3b82f6' },
        { type: 'line', label: 'UP', values: upper, dash: [4, 3], width: 1.1, color: '#3b82f6' },
        { type: 'line', label: 'MID', values: mid, width: 1.2, color: '#f0b90b' },
        { type: 'line', label: 'DN', values: lower, dash: [4, 3], width: 1.1, color: '#3b82f6' },
      ];
    },
  },
  VWAP: {
    name: 'VWAP',
    desc: '成交量加权均价',
    pane: 'main',
    params: [],
    label: () => 'VWAP',
    compute: (bars) => [{ type: 'line', label: 'VWAP', values: vwapSeries(bars), dash: [3, 3], width: 1.3, color: '#8b5cf6' }],
  },
  VRVP: {
    name: 'VRVP',
    desc: '可视区间量分布',
    pane: 'main',
    params: [P('rows', '格数', 100, 40, 240, 5), P('width', '宽度%', 45, 20, 90, 5)],
    label: (p) => `VRVP(${p.rows})`,
    compute: (bars, p) => [{ type: 'profile', label: 'VRVP', params: { rows: p.rows, width: p.width, quote: true, delta: true } }],
  },
  CHNRMA: {
    name: 'CHN-RMA',
    desc: '六边形均线组',
    pane: 'main',
    params: [],
    label: () => 'CHN-RMA',
    compute: (bars) => {
      const hlc3 = bars.map((b) => (b.h + b.l + b.c) / 3);
      return [7, 19, 37, 61, 91, 127].map((n, i) => ({
        type: 'line',
        label: `RMA${n}`,
        values: rma(hlc3, n),
        width: 1,
        color: PALETTE[i % PALETTE.length],
        alpha: 0.9,
      }));
    },
  },
  VOL: {
    name: 'VOL',
    desc: '成交量（主图底部）',
    pane: 'main',
    params: [P('maLength', '均量周期', 20, 0, 120)],
    label: (p) => (p.maLength ? `VOL MA${p.maLength}` : 'VOL'),
    compute: (bars, p) => {
      const vols = bars.map((b) => b.v);
      const out = [{ type: 'hist', label: 'VOL', values: vols, colorByBar: true, overlay: 0.2, alpha: 0.5 }];
      if (p.maLength > 0) {
        out.push({ type: 'line', label: `MA${p.maLength}`, values: sma(vols, p.maLength), overlay: 0.2, width: 1.1, alpha: 0.75, color: '#f0b90b' });
      }
      return out;
    },
  },
  MACD: {
    name: 'MACD',
    desc: '异同移动平均',
    pane: 'sub',
    params: [P('fast', '快线', 12, 2, 100), P('slow', '慢线', 26, 3, 200), P('signal', '信号', 9, 2, 100)],
    label: (p) => `MACD(${p.fast},${p.slow},${p.signal})`,
    compute: (bars, p) => {
      const { line, sig, hist } = macdSeries(bars, p.fast, p.slow, p.signal);
      return [
        { type: 'hist', label: 'HIST', values: hist, colorBySign: true },
        { type: 'line', label: 'DIF', values: line, width: 1.2, color: '#f0b90b' },
        { type: 'line', label: 'DEA', values: sig, width: 1.2, color: '#3b82f6' },
      ];
    },
    zero: true,
  },
  RSI: {
    name: 'RSI',
    desc: '相对强弱',
    pane: 'sub',
    params: [P('length', '周期', 14, 2, 200)],
    label: (p) => `RSI(${p.length})`,
    compute: (bars, p) => [{ type: 'line', label: `RSI${p.length}`, values: rsiSeries(bars, p.length), width: 1.4, color: '#8b5cf6' }],
    fixedScale: [0, 100],
    guides: [30, 70],
  },
  KDJ: {
    name: 'KDJ',
    desc: '随机指标',
    pane: 'sub',
    params: [P('length', '周期', 9, 2, 200), P('m1', 'K平滑', 3, 1, 20), P('m2', 'D平滑', 3, 1, 20)],
    label: (p) => `KDJ(${p.length},${p.m1},${p.m2})`,
    compute: (bars, p) => {
      const { k, d, j } = kdjSeries(bars, p.length, p.m1, p.m2);
      return [
        { type: 'line', label: 'K', values: k, width: 1.2, color: '#f0b90b' },
        { type: 'line', label: 'D', values: d, width: 1.2, color: '#3b82f6' },
        { type: 'line', label: 'J', values: j, width: 1.2, color: '#e1567c' },
      ];
    },
    fixedScale: [0, 100],
    guides: [20, 80],
  },
  ATR: {
    name: 'ATR',
    desc: '真实波幅',
    pane: 'sub',
    params: [P('length', '周期', 14, 1, 200)],
    label: (p) => `ATR(${p.length})`,
    compute: (bars, p) => [{ type: 'line', label: `ATR${p.length}`, values: atrSeries(bars, p.length), width: 1.4, color: '#14b8a6' }],
  },
};

export const IND_ORDER = ['MA', 'EMA', 'BOLL', 'VWAP', 'VRVP', 'CHNRMA', 'VOL', 'MACD', 'RSI', 'KDJ', 'ATR'];

export const DEFAULT_INDICATORS = [
  { key: 'ma7', id: 'MA', on: true, params: { length: 7 } },
  { key: 'ma25', id: 'MA', on: true, params: { length: 25 } },
  { key: 'vol', id: 'VOL', on: true, params: { maLength: 20 } },
];

/** 计算一个指标实例；参数缺省用注册表默认值补齐 */
export function computeIndicator(inst, bars) {
  const def = IND[inst.id];
  if (!def || !bars || !bars.length) return null;
  const p = {};
  for (const param of def.params) {
    const v = inst.params && inst.params[param.k];
    p[param.k] = Number.isFinite(Number(v)) ? Number(v) : param.def;
  }
  const series = def.compute(bars, p) || [];
  return {
    key: inst.key,
    id: inst.id,
    label: def.label(p),
    pane: def.pane,
    series,
    guides: def.guides || [],
    fixedScale: def.fixedScale || null,
    zero: Boolean(def.zero),
    params: p,
  };
}

export const computeAll = (instances, bars) => {
  const out = (instances || [])
    .filter((i) => i.on !== false)
    .map((i) => computeIndicator(i, bars))
    .filter(Boolean);
  // 主图里没指定颜色的线（MA/EMA 这类）按出现顺序分色，否则两条均线都是灰的
  let ci = 0;
  for (const ind of out) {
    if (ind.pane !== 'main') continue;
    for (const s of ind.series) {
      if (s.type === 'line' && !s.color) {
        s.color = PALETTE[ci % PALETTE.length];
        ci += 1;
      }
    }
  }
  return out;
};
