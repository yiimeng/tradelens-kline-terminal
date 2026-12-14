/* 通用工具：主题、格式化、数值刻度 */

export const THEMES = {
  light: {
    bg: '#ffffff',
    panel: '#fbfcfe',
    border: '#e3e7ef',
    grid: '#eff2f7',
    text: '#131722',
    muted: '#6b7280',
    axisText: '#5c6472',
    crosshair: '#8b95a7',
    labelBg: '#131722',
    labelText: '#ffffff',
    watermark: 'rgba(19,23,34,0.05)',
    accent: '#2962ff',
    sep: '#dfe3ec',
  },
  dark: {
    bg: '#131722',
    panel: '#171b26',
    border: '#2a2e39',
    grid: '#1e222d',
    text: '#d6dae4',
    muted: '#868b98',
    axisText: '#9aa0ad',
    crosshair: '#758696',
    labelBg: '#363a45',
    labelText: '#ffffff',
    watermark: 'rgba(214,218,228,0.05)',
    accent: '#2962ff',
    sep: '#2a2e39',
  },
};

export const SERIES_COLORS = [
  '#2962ff', '#ff6d00', '#ab47bc', '#00bcd4', '#ec407a',
  '#f9a825', '#5c6bc0', '#26a69a', '#ef5350', '#8d6e63',
];

/* 涨跌配色：cn = 涨红跌绿（默认），us = 涨绿跌红 */
export const UPDOWN = {
  cn: { up: '#f23645', down: '#089981', upVol: 'rgba(242,54,69,0.28)', downVol: 'rgba(8,153,129,0.28)' },
  us: { up: '#089981', down: '#f23645', upVol: 'rgba(8,153,129,0.28)', downVol: 'rgba(242,54,69,0.28)' },
};

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function priceDigits(v) {
  const a = Math.abs(v);
  if (a >= 10) return 2;
  if (a >= 1) return 3;
  if (a >= 0.1) return 4;
  if (a >= 0.01) return 5;
  if (a >= 0.001) return 6;
  if (a >= 0.0001) return 7;
  return 8;
}

/** 稳定币对的价格位数：USDC/USDT 这类 1.0000x 的报价，3 位小数会糊成 1.001 */
export const STABLE_DIGITS = 5;
const STABLE_COINS = [
  'USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDP', 'BUSD',
  'PYUSD', 'USDE', 'USD1', 'USD',
];

/** 只在「base 和 quote 都是稳定币」时成立，BTCUSDT / XRPUSDT / ETHBTC / EURUSD 都不算 */
export function isStablePair(symbol) {
  // 移动端标的 id 带 `crypto:` 前缀，先剥掉再判
  const s = String(symbol || '').toUpperCase().replace(/^[A-Z]+:/, '');
  if (!/^[A-Z0-9]{4,20}$/.test(s)) return false;
  for (const q of STABLE_COINS) {
    if (s.endsWith(q) && s.length > q.length && STABLE_COINS.includes(s.slice(0, -q.length))) return true;
  }
  return false;
}

/**
 * 按价格轴刻度步长补小数位：默认位数只看价格量级，窄区间会全糊成同一个数。
 * 口径是「至少能分辨半个刻度步长」：USDC/USDT 这类 1.0000x 稳定币对步长 0.0001
 * → 5 位（1.00070 / 1.00080 才不会都变成 1.001）；BTC 步长 200 → 不加位。
 * @param {number} step 相邻刻度的最小差
 * @param {number} base 标的已有位数（外汇 fixedDigits=4 等），只作下限
 */
export function digitsForStep(step, base = 0) {
  if (!(step > 0) || !Number.isFinite(step)) return base;
  // -1e-9 抵消 0.00001 这类 10 的幂在 log10 上的浮点尾巴，别凭空多一位
  const need = Math.max(0, Math.ceil(-Math.log10(step / 2) - 1e-9));
  return Math.min(8, Math.max(base, need));
}

export function fmtPrice(v, digits) {
  if (v === null || v === undefined || Number.isNaN(v)) return '--';
  const d = digits === undefined ? priceDigits(v) : digits;
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtVol(v) {
  if (!v && v !== 0) return '--';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
  return v.toFixed(2);
}

/**
 * 成交数量（币的个数）。**不能**用 fmtVol：那会把 0.0747 BTC 显示成 "0.07"
 * （数量错 6%），大数量还会加 K/M 后缀（"2.00K" 个 DOGE 是什么鬼）。
 * 这里保留足够有效数字，保证界面上「数量 × 价格 = 成交额」能自己对上账。
 */
export function fmtQty(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '--';
  if (v === 0) return '0';
  const a = Math.abs(v);
  let s;
  if (a >= 1e9) s = v.toExponential(3);
  else if (a >= 1e4) s = v.toFixed(1);
  else if (a >= 1) s = v.toFixed(4);
  else if (a >= 1e-6) s = v.toFixed(Math.min(10, Math.ceil(-Math.log10(a)) + 6));
  else s = v.toExponential(3);
  // 去掉无意义的尾随 0
  return String(s).includes('e') ? s : String(s).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

export function fmtPct(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '--';
  return (v >= 0 ? '+' : '') + v.toFixed(digits) + '%';
}

const pad2 = (n) => String(n).padStart(2, '0');

export function fmtClock(tSec) {
  const d = new Date(tSec * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 时间轴标签：周期越短，信息越细 */
export function fmtAxisTime(tSec, interval) {
  const d = new Date(tSec * 1000);
  const M = pad2(d.getMonth() + 1);
  const D = pad2(d.getDate());
  if (interval === '1w' || interval === '1M') return `${String(d.getFullYear()).slice(2)}/${M}`;
  // 季度（经济数据用）
  if (interval === '1Q') return `${String(d.getFullYear()).slice(2)}/Q${Math.floor(d.getMonth() / 3) + 1}`;
  if (interval === '1d') return `${M}/${D}`;
  if (interval === '4h' || interval === '1h') return `${M}/${D} ${pad2(d.getHours())}:00`;
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtFullTime(tSec, interval) {
  const d = new Date(tSec * 1000);
  const M = pad2(d.getMonth() + 1);
  const D = pad2(d.getDate());
  const date = `${d.getFullYear()}-${M}-${D}`;
  if (interval === '1d' || interval === '1w' || interval === '1M') return date;
  if (interval === '1Q') return `${d.getFullYear()} Q${Math.floor(d.getMonth() / 3) + 1}`;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function niceStep(range, targetTicks) {
  if (!(range > 0) || !(targetTicks > 0)) return 1;
  const raw = range / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  let step;
  if (norm <= 1) step = 1;
  else if (norm <= 2) step = 2;
  else if (norm <= 2.5) step = 2.5;
  else if (norm <= 5) step = 5;
  else step = 10;
  return step * mag;
}

/**
 * 清洗单根 K 线的影线。
 *
 * 上游偶发会把最低价写错一位（实测 SPY.US 2026-02-01：
 * o=684.24 h=691.53 **l=68.47** c=690.02），或旧版减法前复权给出负价。
 * 这种单点脏数据会把价格尺（尤其对数尺）整个撑坏，K 线被挤到画面顶部，
 * 而「A / 自适应」按同一批数据重算，怎么点都回不来。
 *
 * 只做显示层的稳健化，不改 bars 本身（指标仍按原始数据算）：
 *   · 整根非有限或非正 → 返回 null（不参与值域、不画）
 *   · low 高于实体下沿，或低于实体下沿的一半 → 用实体下沿代替
 *   · high 低于实体上沿，或高于实体上沿的两倍 → 用实体上沿代替
 * 正常插针（影线在 ±50% 内）原样保留。
 */
export function cleanWick(b) {
  if (!b) return null;
  const { o, h, l, c } = b;
  if (![o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) return null;
  const bodyLo = Math.min(o, c);
  const bodyHi = Math.max(o, c);
  return {
    l: (l <= bodyLo && l >= bodyLo * 0.5) ? l : bodyLo,
    h: (h >= bodyHi && h <= bodyHi * 2) ? h : bodyHi,
  };
}

export function hexA(hex, alpha) {
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(n.slice(0, 2), 16);
  const g = parseInt(n.slice(2, 4), 16);
  const b = parseInt(n.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

let seq = 0;
export const uid = (p = 'id') => `${p}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

export function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let lastArgs = null;
  return (...args) => {
    lastArgs = args;
    const now = Date.now();
    const wait = ms - (now - last);
    if (wait <= 0) {
      last = now;
      fn(...lastArgs);
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        fn(...lastArgs);
      }, wait);
    }
  };
}

export function loadLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}

export function saveLS(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // 配额满 / 隐私模式：返回 false 让调用方决定提示还是降级，别静默丢数据
    return false;
  }
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}
