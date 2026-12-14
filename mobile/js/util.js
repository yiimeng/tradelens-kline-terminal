/* 通用工具：格式化、刻度、颜色、本地存储
 * 全部纯函数，Node 单测可直接 import。
 */

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** 价格小数位：加密小币要能显示 0.00001234，股票只留 2 位 */
export function priceDigits(v) {
  const a = Math.abs(Number(v));
  if (!Number.isFinite(a) || a === 0) return 2;
  if (a >= 1000) return 2;
  if (a >= 1) return a >= 100 ? 2 : 3;
  if (a >= 0.01) return 5;
  if (a >= 0.0001) return 6;
  return 8;
}

/** 稳定币对的价格位数（与桌面版同口径）：1.0000x 的报价 3 位小数会糊成 1.001 */
export const STABLE_DIGITS = 5;
const STABLE_COINS = [
  'USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDP', 'BUSD',
  'PYUSD', 'USDE', 'USD1', 'USD',
];

/** base 和 quote 都是稳定币才算，BTCUSDT / XRPUSDT / ETHBTC / EURUSD 都不算 */
export function isStablePair(symbol) {
  // 标的 id 带 `crypto:` / `em:` 前缀，先剥掉再判
  const s = String(symbol || '').toUpperCase().replace(/^[A-Z]+:/, '');
  if (!/^[A-Z0-9]{4,20}$/.test(s)) return false;
  for (const q of STABLE_COINS) {
    if (s.endsWith(q) && s.length > q.length && STABLE_COINS.includes(s.slice(0, -q.length))) return true;
  }
  return false;
}

/**
 * 按价格轴刻度步长补小数位（与桌面版同口径）：默认位数只看价格量级，
 * USDC/USDT 这类 1.0000x 稳定币对的步长 0.0001 会让 3 位小数全糊成 1.001。
 * 至少能分辨半个刻度步长 → 5 位。BTC 这类大步长标的不加位。
 */
export function digitsForStep(step, base = 0) {
  if (!(step > 0) || !Number.isFinite(step)) return base;
  const need = Math.max(0, Math.ceil(-Math.log10(step / 2) - 1e-9));
  return Math.min(8, Math.max(base, need));
}

export function fmtPrice(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '--';
  const d = digits === undefined ? priceDigits(n) : digits;
  return n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** 成交量：万/亿，保留两位有效 */
export function fmtVol(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '--';
  const a = Math.abs(n);
  if (a >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (a >= 1e4) return `${(n / 1e4).toFixed(2)}万`;
  if (a >= 100) return n.toFixed(0);
  if (a >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

export function fmtPct(v, digits = 2) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '--';
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

/** 时间轴标签：按周期选粒度（本地时区，中国用户即北京时间） */
export function fmtAxisTime(tSec, interval) {
  const d = new Date(tSec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  if (interval === '1d' || interval === '1w') return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (interval === '1M') return `${d.getFullYear()}-${p(d.getMonth() + 1)}`;
  if (interval === '1m' || interval === '5m' || interval === '15m' || interval === '30m') {
    return `${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 十字光标读数：带星期/完整日期 */
export function fmtFullTime(tSec, interval) {
  const d = new Date(tSec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  if (interval === '1d' || interval === '1w' || interval === '1M') return `${date} ${wk}`;
  return `${date} ${p(d.getHours())}:${p(d.getMinutes())} ${wk}`;
}

/** 刻度步长取 1/2/5×10^n */
export function niceStep(range, targetTicks) {
  const raw = Math.abs(range) / Math.max(1, targetTicks);
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return mult * mag;
}

export function hexA(hex, alpha) {
  const h = String(hex || '').replace('#', '');
  if (h.length !== 6) return `rgba(120,130,150,${alpha})`;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

export const uid = (() => {
  let n = 0;
  return (p = 'id') => `${p}_${(n += 1)}`;
})();

export function loadLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function saveLS(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* 隐私模式/超额，忽略 */ }
}

export function debounce(fn, ms) {
  let t = 0;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export const rafThrottle = (fn) => {
  let queued = false;
  return (...args) => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      fn(...args);
    });
  };
};

/** 带超时的 fetch（手机网络切基站/进电梯时，没有超时会一直挂着） */
export function fetchWithTimeout(url, ms = 9000, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}
