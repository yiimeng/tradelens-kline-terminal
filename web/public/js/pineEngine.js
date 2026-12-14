/* Pine 脚本引擎（渲染进程侧）
 *
 * 职责边界：
 *   - 脚本库（localStorage `tl.pine.scripts`）
 *   - 把脚本注册成动态指标类型 `PINE:<id>`，沿用 INDICATORS 注册表 + compileIndicator 的既有链路
 *   - 异步跑 worker（桌面 IPC `pine:run` / 浏览器 `POST /api/pine`），结果进模块级缓存
 *   - 把 worker 的紧凑结果翻成 chart.js 认识的序列（line/hist/band/levels/zones/vbands/points/labels）
 *
 * 为什么是「缓存 + refreshIndicators」：指标 compute 必须同步（见 indicators.js），
 * 异步数据只能先落缓存再触发重算 —— 与市场宽度/环境指标同一套路，别改成 Promise 指标。
 */

import { INDICATORS } from './indicators.js';

const STORE_KEY = 'tl.pine.scripts';
const POLL_MS = 700;

/* ---------------- 脚本库 ---------------- */

let scripts = null;                 // [{id, name, source, inputs, overlay, paramsDef, paramsSig, updated}]
const results = new Map();          // instKey → { sig, payload, error, ms }
const running = new Set();          // 正在跑的 sig
const listeners = new Set();
const chartRefs = new Set();

let seq = 0;
const uid = () => { seq += 1; return `ps${Date.now().toString(36)}${seq.toString(36)}`; };

export function listScripts() {
  if (scripts) return scripts;
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    scripts = Array.isArray(raw) ? raw.filter((s) => s && s.id && typeof s.source === 'string') : [];
  } catch {
    scripts = [];
  }
  for (const s of scripts) {
    if (!s.name) s.name = '未命名脚本';
    if (!s.inputs || typeof s.inputs !== 'object') s.inputs = {};
    if (!Array.isArray(s.paramsDef)) s.paramsDef = [];
    if (typeof s.overlay !== 'boolean') s.overlay = true;
    register(s);
  }
  return scripts;
}

function persist() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(scripts || [])); } catch { /* 配额满就不存 */ }
}

export function getScript(id) {
  return listScripts().find((s) => s.id === id) || null;
}

export function saveScript(patch) {
  listScripts();
  const now = Date.now();
  let s = patch && patch.id ? getScript(patch.id) : null;
  if (!s) {
    s = {
      id: uid(), name: '未命名脚本', source: '', inputs: {}, overlay: true, paramsDef: [], updated: now,
    };
    scripts.unshift(s);
  }
  if (patch) {
    for (const k of ['name', 'source', 'inputs', 'overlay', 'paramsDef']) {
      if (patch[k] !== undefined) s[k] = patch[k];
    }
  }
  s.updated = now;
  persist();
  register(s);
  emit({ type: 'saved', id: s.id, name: s.name });
  return s;
}

export function deleteScript(id) {
  listScripts();
  const i = scripts.findIndex((s) => s.id === id);
  if (i < 0) return false;
  scripts.splice(i, 1);
  delete INDICATORS[typeOf(id)];
  for (const k of [...results.keys()]) if (k.startsWith(`${id}|`)) results.delete(k);
  persist();
  emit({ type: 'deleted', id });
  return true;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(ev) {
  for (const fn of listeners) { try { fn(ev); } catch { /* 订阅方自己的错自己负责 */ } }
}

/* ---------------- 注册成指标 ---------------- */

const PINE_PREFIX = 'PINE:';
export const isPineType = (t) => String(t || '').startsWith(PINE_PREFIX);
export const scriptIdOfType = (t) => String(t || '').slice(PINE_PREFIX.length);
export const typeOf = (scriptId) => `${PINE_PREFIX}${scriptId}`;

function buildParams(script) {
  const defs = Array.isArray(script.paramsDef) ? script.paramsDef : [];
  return defs.map((d) => {
    const base = {
      key: d.key,
      label: d.label || d.key,
      min: Number.isFinite(d.min) ? d.min : -1e12,
      max: Number.isFinite(d.max) ? d.max : 1e12,
      step: Number.isFinite(d.step) ? d.step : (d.type === 'int' ? 1 : 0.01),
    };
    if (d.type === 'bool') {
      return { ...base, type: 'select', options: [[0, '关闭'], [1, '开启']], def: d.def ? 1 : 0 };
    }
    if (Array.isArray(d.options) && d.options.length) {
      return {
        ...base,
        type: 'select',
        options: d.options.map((o) => [o, String(o)]),
        def: d.def === undefined ? d.options[0] : d.def,
      };
    }
    if (d.type === 'string') return { ...base, type: 'text', def: d.def == null ? '' : String(d.def) };
    return { ...base, type: 'number', def: Number.isFinite(d.def) ? d.def : 0 };
  });
}

/** 登记进 INDICATORS；重复登记只换元数据（compute 每次都重新生成，闭包指向同一个 script 对象） */
export function register(script) {
  if (!script || !script.id) return null;
  const pane = script.overlay === false ? 'sub' : 'main';
  const def = {
    name: script.name || 'Pine 脚本',
    group: 'Pine 脚本',
    pane,
    params: buildParams(script),
    label: () => script.name || 'Pine 脚本',
    digits: pane === 'sub' ? 2 : null,
    compute: (bars, params, symbol, inst) => seriesFor(script, bars, params, inst),
  };
  INDICATORS[typeOf(script.id)] = def;
  return def;
}

/* ---------------- 运行 ---------------- */

function barsPayload(chart) {
  const bars = chart.bars || [];
  const n = bars.length;
  const t = new Array(n), o = new Array(n), h = new Array(n), l = new Array(n), c = new Array(n), v = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const b = bars[i];
    t[i] = b.t; o[i] = b.o; h[i] = b.h; l[i] = b.l; c[i] = b.c; v[i] = b.v || 0;
  }
  return { t, o, h, l, c, v };
}

function hash(s) {
  let h1 = 5381, h2 = 52711;
  const str = String(s);
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = (h1 * 33) ^ ch;
    h2 = (h2 * 31) ^ ch;
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${str.length.toString(36)}`;
}

function barsKeyOf(chart) {
  const bars = chart.bars || [];
  const n = bars.length;
  if (!n) return '0';
  return `${n}:${bars[n - 1].t}:${bars[0].t}`;
}

async function call(payload) {
  const native = typeof window !== 'undefined' ? window.native : null;
  if (native && typeof native.pineRun === 'function') return native.pineRun(payload);
  const res = await fetch('./api/pine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  return res.json();
}

/**
 * 确保某脚本在某个图表实例上跑过一次且结果与当前 K 线/参数对齐。
 * inst 可省略（编辑器预览场景传一个伪实例）。
 */
export function ensureRun(script, chart, inst, opts = {}) {
  if (!script || !chart) return null;
  const bars = chart.bars || [];
  if (bars.length < 2) return null;
  const instKey = (inst && inst.key) || `preview|${script.id}`;
  const inputs = inst && inst.params ? { ...inst.params } : (script.inputs || {});
  const sig = [
    script.id, chart.symbol, chart.interval, barsKeyOf(chart),
    hash(script.source), hash(JSON.stringify(inputs)),
  ].join('|');

  const hit = results.get(instKey);
  if (hit && hit.sig === sig && !opts.force) return hit;
  if (running.has(sig)) return hit || null;

  running.add(sig);
  const t0 = Date.now();
  emit({ type: 'run', id: script.id, instKey, name: script.name });

  call({
    key: sig,
    source: script.source,
    inputs,
    ticker: chart.symbol,
    interval: chart.interval,
    bars: barsPayload(chart),
  }).then((res) => {
    running.delete(sig);
    if (!res || !res.ok) {
      const msg = (res && res.error) || 'Pine 运行失败';
      results.set(instKey, { sig, payload: null, error: msg, ms: Date.now() - t0 });
      emit({ type: 'error', id: script.id, instKey, name: script.name, message: msg });
      repaint(instKey);
      return;
    }
    const data = res.data;
    const ms = data.meta ? data.meta.ms : Date.now() - t0;
    results.set(instKey, { sig, payload: data, error: null, ms });
    syncMeta(script, data);
    emit({ type: 'ok', id: script.id, instKey, name: script.name, ms, payload: data });
    repaint(instKey);
  }).catch((err) => {
    running.delete(sig);
    const msg = String((err && err.message) || err);
    results.set(instKey, { sig, payload: null, error: msg, ms: Date.now() - t0 });
    emit({ type: 'error', id: script.id, instKey, name: script.name, message: msg });
    repaint(instKey);
  });

  return hit || null;
}

function syncMeta(script, data) {
  const meta = data && data.meta;
  if (!meta || script.__synthetic) return;
  const defs = (meta.inputs || []).map((it) => ({
    key: it.title || it.name || it.id,
    label: it.title || it.name || it.id,
    type: it.type,
    def: it.defval,
    min: it.minval,
    max: it.maxval,
    options: it.options || null,
  })).filter((d) => d.key);
  const sigNow = hash(JSON.stringify(defs));
  const overlay = meta.overlay !== false;
  if (sigNow !== script.paramsSig || overlay !== script.overlay) {
    script.paramsDef = defs;
    script.paramsSig = sigNow;
    script.overlay = overlay;
    register(script);
    persist();
    emit({ type: 'meta', id: script.id, overlay, defs });
  }
}

/* ---------------- 结果 → chart 序列 ---------------- */

function hexAlpha(color) {
  if (typeof color !== 'string') return { hex: '#8b5cf6', alpha: 0.15 };
  const m8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(color);
  if (m8) return { hex: `#${m8[1]}`, alpha: Math.round((parseInt(m8[2], 16) / 255) * 100) / 100 };
  const mr = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/i.exec(color);
  if (mr) {
    const h = (v) => Number(v).toString(16).padStart(2, '0');
    return { hex: `#${h(mr[1])}${h(mr[2])}${h(mr[3])}`, alpha: mr[4] === undefined ? 1 : Number(mr[4]) };
  }
  return { hex: color, alpha: 0.15 };
}

/** 逐点颜色拆成同色连续段：chart.js 的线只吃单色（hist 才吃逐根色） */
function splitRuns(values, colors, base, cap = 80) {
  const out = [];
  let cur = null;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    const c = (colors && colors[i]) || base;
    if (v === null || v === undefined || !Number.isFinite(v)) { cur = null; continue; }
    if (!cur || cur.color !== c) {
      cur = { color: c, values: new Array(values.length).fill(null) };
      out.push(cur);
      if (out.length > cap) return null;   // 段太多就别拆，退回单色
    }
    cur.values[i] = v;
  }
  return out;
}

function coerceLength(values, n) {
  if (!Array.isArray(values)) return null;
  if (values.length === n) return values;
  if (values.length > n) return values.slice(values.length - n);
  return [...new Array(n - values.length).fill(null), ...values];
}

function seriesFor(script, bars, params, inst) {
  const n = bars.length;
  const instKey = (inst && inst.key) || `preview|${script.id}`;
  const hit = results.get(instKey);
  if (!hit || !hit.payload) return [];
  const p = hit.payload;
  const out = [];

  for (const s of (p.series || [])) {
    if (s.hidden) continue;
    const values = coerceLength(s.values, n);
    if (!values) continue;
    const base = s.color || '#2962ff';
    const type = s.kind === 'hist' ? 'hist' : 'line';
    const width = s.linewidth || 1.4;
    const runs = s.colors ? splitRuns(values, s.colors, base) : null;
    if (!runs) {
      out.push({ type, label: s.title || 'PINE', values, color: base, width });
    } else {
      for (const r of runs) out.push({ type, label: s.title || 'PINE', values: r.values, color: r.color, width });
    }
  }

  // fill(p1, p2) → band
  for (const f of (p.fills || [])) {
    const a = (p.series || []).find((x) => x.key === f.a);
    const b = (p.series || []).find((x) => x.key === f.b);
    if (!a || !b) continue;
    const up = coerceLength(a.values, n), dn = coerceLength(b.values, n);
    if (!up || !dn) continue;
    const { hex, alpha } = hexAlpha(f.color);
    out.push({ type: 'band', label: 'FILL', upper: up, lower: dn, color: hex, alpha: Math.max(0.06, alpha) });
  }

  // hline → levels（横贯全幅）
  if (Array.isArray(p.lines) && p.lines.length) {
    out.push({
      type: 'levels',
      label: 'HLINE',
      items: p.lines.map((l) => ({
        i1: 0, i2: Math.max(0, n - 1), p: l.p, color: l.color,
        dash: l.dash || [4, 3], width: 1, label: l.title || '',
      })),
    });
  }

  // bgcolor → vbands（逐根底色，画在 K 线之下）
  if (Array.isArray(p.spans) && p.spans.length) {
    const bands = [];
    for (const sp of p.spans) {
      const { hex, alpha } = hexAlpha(sp.color);
      const a = Math.max(0, sp.i1), b = Math.min(n - 1, sp.i2);
      for (let i = a; i <= b && bands.length < 4000; i += 1) bands.push({ t: bars[i].t, color: hex, alpha });
    }
    if (bands.length) out.push({ type: 'vbands', label: 'BGCOLOR', bands });
  }

  // plotshape / plotchar → points
  if (Array.isArray(p.shapes) && p.shapes.length) {
    const pts = [];
    for (const s of p.shapes) {
      if (!(s.i >= 0 && s.i < n)) continue;
      const bar = bars[s.i];
      let price = s.p;
      if (!Number.isFinite(price)) {
        const loc = String(s.location || '');
        if (/above/i.test(loc)) price = bar.h * 1.004;
        else if (/below/i.test(loc)) price = bar.l * 0.996;
        else continue;
      }
      pts.push({ t: bar.t, p: price, r: 3, color: s.color });
    }
    if (pts.length) out.push({ type: 'points', label: 'SHAPE', points: pts });
  }

  // label.new → labels
  const labels = (p.drawings && p.drawings.labels) || [];
  if (labels.length) {
    const items = [];
    for (const l of labels) {
      if (l._deleted) continue;
      const i = Math.round(Number(l.x));
      if (!(i >= 0 && i < n)) continue;
      items.push({
        t: bars[i].t,
        p: Number(l.y),
        text: String(l.text == null ? '' : l.text),
        above: /up/i.test(String(l.style || '')),
        bg: hexAlpha(l.color || '#ffe25a').hex,
        fg: hexAlpha(l.textcolor || '#16181d').hex,
      });
      if (items.length >= 300) break;
    }
    if (items.length) out.push({ type: 'labels', label: 'LABEL', items });
  }

  // box.new → zones
  const boxes = (p.drawings && p.drawings.boxes) || [];
  if (boxes.length) {
    const items = [];
    for (const b of boxes) {
      if (b._deleted) continue;
      const i1 = Math.round(Number(b.left)), i2 = Math.round(Number(b.right));
      if (!Number.isFinite(i1) || !Number.isFinite(i2)) continue;
      const { hex, alpha } = hexAlpha(b.bgcolor || b.border_color || '#8b5cf6');
      items.push({
        i1: Math.min(i1, i2), i2: Math.max(i1, i2),
        p1: Number(b.top), p2: Number(b.bottom), color: hex,
        alpha: Math.min(0.6, Math.max(0.06, alpha || 0.12)),
      });
      if (items.length >= 200) break;
    }
    if (items.length) out.push({ type: 'zones', label: 'BOX', items });
  }

  /* strategy 回测：每笔成交画「入场 / 出场」两段横虚线，横跨持仓区间。
   * 口径与策略面板一致：买卖点不画三角（见 suite17），只用虚线表达价位。 */
  const trades = (p.meta && p.meta.strategy && p.meta.strategy.trades) || [];
  if (trades.length) {
    const items = [];
    for (const t of trades.slice(-40)) {
      if (!(t.i1 >= 0 && t.i2 < n)) continue;
      const dir = t.profit >= 0 ? 1 : -1;      // 盈利走涨色、亏损走跌色（跟随 cn/us 切换）
      const span = { i1: t.i1, i2: Math.max(t.i1, t.i2), dir, color: null };
      items.push({ ...span, p: t.p1, dash: [5, 4], width: 1, label: '' });
      items.push({ ...span, p: t.p2, dash: [2, 3], width: 1, label: '' });
    }
    if (items.length) out.push({ type: 'levels', label: 'BACKTEST', items });
  }

  return out;
}

/* ---------------- 图表侧编排 ---------------- */

let timer = null;

export function trackChart(chart) {
  if (!chart) return () => {};
  chartRefs.add(chart);
  return () => chartRefs.delete(chart);
}

export const pineInstances = (chart) => (chart.indicators || []).filter((i) => isPineType(i.type));

function chartsWith(instKey) {
  const out = [];
  for (const chart of chartRefs) {
    if (pineInstances(chart).some((i) => i.key === instKey)) out.push(chart);
  }
  return out;
}

function repaint(instKey) {
  const list = chartsWith(instKey);
  for (const chart of list) {
    try { chart.refreshIndicators(); } catch { /* 图表已销毁 */ }
  }
}

/** 主动触发某脚本在指定图表上重跑（编辑器「运行」按钮） */
export function runOn(chart, script, inst) {
  return ensureRun(script, chart, inst, { force: true });
}

function tick() {
  for (const chart of chartRefs) {
    const insts = pineInstances(chart);
    if (!insts.length) continue;
    for (const inst of insts) {
      const s = getScript(scriptIdOfType(inst.type));
      if (!s) continue;
      const bKey = `${barsKeyOf(chart)}|${hash(JSON.stringify(inst.params || {}))}|${hash(s.source)}`;
      if (inst.__pineBarsKey === bKey) continue;
      inst.__pineBarsKey = bKey;
      ensureRun(s, chart, inst);
    }
  }
}

export function start() {
  listScripts();
  if (timer) return;
  timer = setInterval(tick, POLL_MS);
  if (timer.unref) timer.unref();
}

export function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

export function statusOf(instKey) {
  return results.get(instKey) || null;
}

/** 编辑器预览用：不落库的临时脚本对象 */
export function previewScript(source, id = 'preview') {
  return {
    id, name: '预览', source, inputs: {}, overlay: true, paramsDef: [], __synthetic: true,
  };
}

/* 模块加载即把已存脚本登记进 INDICATORS：
 * app.js 恢复布局时用 INDICATORS[type] 过滤（migrateSlot / chart.indicators），
 * 晚一步登记会让历史实例被当成未知类型丢掉。 */
try {
  if (typeof localStorage !== 'undefined') listScripts();
} catch { /* 隐私模式取不到 localStorage 就等 start() 再说 */ }
