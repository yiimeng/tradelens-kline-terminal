/* 应用层：状态、界面、抽屉、搜索、刷新
 *
 * 与桌面版不同，这里没有选股/策略/资金流，只服务「出门看一眼图」这一个场景：
 * 打开就是上次看的标的，横竖屏都能用，断网先给缓存，回网自动续上。
 */

import { Chart } from './chart.js';
import {
  CRYPTO_CATALOG, FOREX_CATALOG, BUILTIN_SYMBOLS, DEFAULT_WATCH, INTERVALS, intervalsFor,
  fetchBars, mergeBars, searchSymbols, changePct, saveBars, loadCachedBars, pruneCache, clearCache,
  KIND_LABEL, setShareCode,
} from './feed.js';
import { IND, IND_ORDER, DEFAULT_INDICATORS, computeAll } from './indicators.js';
import { fmtPrice, fmtPct, priceDigits, loadLS, saveLS, debounce, clamp, uid, isStablePair, STABLE_DIGITS } from './util.js';

const STATE_KEY = 'tl.mobile.state.v1';

/* ---------------- 状态 ---------------- */

const catalogById = new Map([...CRYPTO_CATALOG, ...FOREX_CATALOG].map((c) => [c.id, c]));

function symbolFromId(id) {
  if (BUILTIN_SYMBOLS[id]) return { ...BUILTIN_SYMBOLS[id] };
  if (catalogById.has(id)) return { ...catalogById.get(id) };
  if (String(id).startsWith('crypto:')) {
    const sym = id.slice(7);
    const base = sym.replace(/USDT$/, '');
    return { id, name: `${base}/USDT`, kind: 'crypto', provider: 'auto', base, quote: 'USDT', sym };
  }
  return null;
}

function defaultWatch() {
  return DEFAULT_WATCH.map(symbolFromId).filter(Boolean);
}

const saved = loadLS(STATE_KEY, null);

const state = {
  symbol: (saved && saved.symbol) || symbolFromId('crypto:BTCUSDT'),
  interval: (saved && saved.interval) || '1h',
  indicators: (saved && Array.isArray(saved.indicators) && saved.indicators.length)
    ? saved.indicators
    : DEFAULT_INDICATORS.map((i) => ({ ...i, params: { ...i.params } })),
  watch: (saved && Array.isArray(saved.watch) && saved.watch.length) ? saved.watch : defaultWatch(),
  prefs: {
    theme: 'dark',
    upDown: 'auto',
    log: false,
    grid: true,
    ...((saved && saved.prefs) || {}),
  },
  bars: [],
  provider: '',
  loading: false,
  offline: false,
};

function persist() {
  saveLS(STATE_KEY, {
    symbol: state.symbol,
    interval: state.interval,
    indicators: state.indicators,
    watch: state.watch,
    prefs: state.prefs,
  });
}

/* ---------------- DOM ---------------- */

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
};

const cv = $('#cv');
const wrap = $('#chartWrap');
const sheet = $('#sheet');
const sheetBody = $('#sheetBody');
const scrim = $('#scrim');
const statusEl = $('#status');
const hintEl = $('#hint');

const chart = new Chart(cv, {
  prefs: state.prefs,
  onFirstInteract: () => hintEl.classList.add('hide'),
});

/* ---------------- 主题与配色 ---------------- */

const PROVIDER_LABEL = {
  binance: 'Binance', gate: 'Gate', okx: 'OKX',
  eastmoney: '东方财富', sinaforex: '新浪外汇',
  server: '长历史',
};
const intervalLabel = (id) => (INTERVALS.find((i) => i.id === id) || { label: id }).label;

function upDownColors() {
  const mode = state.prefs.upDown;
  const kind = state.symbol ? state.symbol.kind : 'crypto';
  const redUp = mode === 'red' || (mode === 'auto' && (kind === 'cn' || kind === 'idx' || kind === 'hk'));
  return redUp ? { up: '#ef5350', down: '#26a69a' } : { up: '#26a69a', down: '#ef5350' };
}

function applyTheme() {
  document.documentElement.dataset.theme = state.prefs.theme === 'light' ? 'light' : 'dark';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', state.prefs.theme === 'light' ? '#ffffff' : '#0e1015');
  const c = upDownColors();
  // 顶部涨跌胶囊用的是 CSS 变量，必须跟着配色方案一起换，否则 A 股会「跌了显红」
  document.documentElement.style.setProperty('--up', c.up);
  document.documentElement.style.setProperty('--down', c.down);
  chart.setPrefs({ theme: state.prefs.theme, log: state.prefs.log, grid: state.prefs.grid, ...c });
}

/* ---------------- 顶栏 ---------------- */

function updateHeader() {
  const s = state.symbol;
  if (!s) return;
  $('#symName').textContent = s.name;
  const prov = PROVIDER_LABEL[state.provider] || PROVIDER_LABEL[s.provider] || '';
  $('#symMeta').textContent = `${prov ? `${prov} · ` : ''}${intervalLabel(state.interval)}${state.offline ? ' · 离线缓存' : ''}`;

  const last = state.bars.length ? state.bars[state.bars.length - 1].c : null;
  const priceEl = $('#lastPrice');
  const pill = $('#chgPill');
  if (last === null) {
    priceEl.textContent = '--';
    pill.textContent = '--';
    pill.className = 'chg';
    return;
  }
  // 优先用图表按刻度步长算出的位数；首屏还没绘制时用稳定币对兜底
  const digits = s.kind === 'fx' ? 4
    : (chart.axisDigits ?? (isStablePair(s.sym || s.id) ? STABLE_DIGITS : undefined));
  priceEl.textContent = fmtPrice(last, digits);
  const pct = changePct(state.bars, state.interval);
  if (pct === null || !Number.isFinite(pct)) {
    pill.textContent = '--';
    pill.className = 'chg';
  } else {
    pill.textContent = fmtPct(pct);
    pill.className = `chg ${pct >= 0 ? 'up' : 'down'}`;
  }
}

function renderTFBar() {
  const bar = $('#tfbar');
  bar.innerHTML = '';
  const list = intervalsFor(state.symbol ? state.symbol.kind : 'crypto');
  for (const id of list) {
    const b = el('button', `tf${id === state.interval ? ' on' : ''}`, intervalLabel(id));
    b.type = 'button';
    b.addEventListener('click', () => {
      if (state.interval === id) return;
      state.interval = id;
      persist();
      renderTFBar();
      load({ reset: true });
      const active = bar.querySelector('.tf.on');
      if (active) active.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
    });
    bar.appendChild(b);
  }
  requestAnimationFrame(() => {
    const active = bar.querySelector('.tf.on');
    if (active) active.scrollIntoView({ inline: 'center', block: 'nearest' });
  });
}

/* ---------------- 数据 ---------------- */

let pollTimer = 0;
let pollDelay = 8000;

function flash(msg, ms = 2600) {
  statusEl.textContent = msg;
  statusEl.classList.add('show');
  clearTimeout(flash._t);
  flash._t = setTimeout(() => statusEl.classList.remove('show'), ms);
}

function recompute() {
  chart.setIndicators(computeAll(state.indicators, state.bars));
}

let loadSeq = 0;

async function load({ reset = false, refresh = false } = {}) {
  if (!state.symbol) return;
  // 不用 loading 做互斥：用户连点两个标的时，后一次必须能覆盖前一次
  const seq = (loadSeq += 1);
  const sym = state.symbol;
  const interval = state.interval;
  $('#btnRefresh').classList.add('spin');
  if (!state.bars.length) flash('加载中…', 8000);

  try {
    const res = await fetchBars(sym, interval, 500, { invalidate: refresh });
    if (seq !== loadSeq) return;
    state.bars = res.bars;
    state.provider = res.provider;
    state.offline = false;
    chart.setContext({ interval, symbolLabel: sym.name.split('/')[0], digits: sym.digits || null });
    if (reset) chart.view.count = 120;
    chart.setBars(state.bars);
    recompute();
    updateHeader();
    saveBars(sym, interval, state.bars, res.provider);
    pruneCache();
    statusEl.classList.remove('show');
    pollDelay = sym.kind === 'crypto' ? 7000 : 15000;
    schedulePoll();
  } catch (e) {
    if (seq !== loadSeq) return;
    const cached = loadCachedBars(sym, interval);
    if (cached) {
      state.bars = cached.bars;
      state.provider = cached.provider || '';
      state.offline = true;
      chart.setContext({ interval, symbolLabel: sym.name.split('/')[0], digits: sym.digits || null });
      chart.setBars(state.bars);
      recompute();
      updateHeader();
      flash('网络不可用，显示缓存数据', 3200);
      schedulePoll(6000);
    } else {
      flash(`加载失败：${e.message || '未知错误'}`, 4000);
      schedulePoll(8000);
    }
  } finally {
    if (seq === loadSeq) $('#btnRefresh').classList.remove('spin');
  }
}

/** 增量刷新：只取最后 3 根，合并后保持当前视窗位置 */
async function poll() {
  if (document.visibilityState !== 'visible' || loadSeq === 0) return;
  const sym = state.symbol;
  const interval = state.interval;
  try {
    const res = await fetchBars(sym, interval, 3, { only: state.provider || undefined });
    if (sym.id !== state.symbol.id || interval !== state.interval) return;
    const merged = mergeBars(state.bars, res.bars);
    if (!merged.length) return;
    state.bars = merged;
    state.offline = false;
    chart.setBars(state.bars, { keepView: true });
    updateHeader();
    saveBars(sym, interval, state.bars, res.provider || state.provider);
  } catch {
    state.offline = true;
    updateHeader();
  }
}

function schedulePoll(ms) {
  clearTimeout(pollTimer);
  const delay = ms || pollDelay;
  pollTimer = setTimeout(async () => {
    await poll();
    schedulePoll();
  }, delay);
}

/* ---------------- 抽屉 ---------------- */

let sheetKind = '';
let dragState = null;

function openSheet(kind) {
  sheetKind = kind;
  sheetBody.scrollTop = 0;
  const build = {
    symbol: buildSymbolSheet,
    tf: buildTFSheet,
    ind: buildIndicatorSheet,
    set: buildSettingsSheet,
  }[kind];
  if (!build) return;
  sheetBody.innerHTML = '';
  build(sheetBody);
  sheet.classList.add('on');
  scrim.classList.add('on');
  sheet.setAttribute('aria-hidden', 'false');
}

function closeSheet() {
  sheet.classList.remove('on');
  scrim.classList.remove('on');
  sheet.setAttribute('aria-hidden', 'true');
  sheet.style.transform = '';
  sheetKind = '';
}

function sectionTitle(text) {
  return el('h4', '', text);
}

function rowButton({ title, sub, right, onClick, active }) {
  const row = el('div', 'row');
  if (active) row.style.background = 'var(--accent-soft)';
  const main = el('div', 'r-main');
  main.appendChild(el('div', 'r-title', title));
  if (sub) main.appendChild(el('div', 'r-sub', sub));
  row.appendChild(main);
  if (right) row.appendChild(right);
  if (onClick) {
    row.style.cursor = 'pointer';
    row.addEventListener('click', onClick);
  }
  return row;
}

/* ---------- 标的 ---------- */

function symbolRow(sym, { onPick, onRemove, onAdd } = {}) {
  const sub = sym.kind === 'crypto'
    ? ['加密', sym.cn].filter(Boolean).join(' · ')
    : (sym.cn || KIND_LABEL[sym.kind] || '');
  const right = el('div', 'r-val');
  if (onRemove) {
    const btn = el('button', 'r-act', '✕');
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onRemove(sym);
    });
    right.appendChild(btn);
  } else if (onAdd) {
    const btn = el('button', 'r-act', '+');
    btn.type = 'button';
    btn.style.fontSize = '18px';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onAdd(sym);
    });
    right.appendChild(btn);
  }
  return rowButton({ title: sym.name, sub, right, onClick: () => onPick && onPick(sym) });
}

function buildSymbolSheet(root) {
  const box = el('div', 'search-box');
  box.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';
  const input = el('input');
  input.type = 'search';
  input.placeholder = '搜索代码或名称：BTC、茅台、AAPL';
  input.autocapitalize = 'characters';
  input.spellcheck = false;
  box.appendChild(input);
  root.appendChild(box);

  const resultWrap = el('div');
  root.appendChild(resultWrap);

  const watchWrap = el('div');
  root.appendChild(watchWrap);

  const renderWatch = () => {
    watchWrap.innerHTML = '';
    watchWrap.appendChild(sectionTitle(`自选（${state.watch.length}）`));
    if (!state.watch.length) {
      watchWrap.appendChild(el('div', 'empty', '还没有自选，搜索后点「+」添加'));
      return;
    }
    for (const s of state.watch) {
      watchWrap.appendChild(symbolRow(s, {
        onPick: (sym) => { pickSymbol(sym); closeSheet(); },
        onRemove: (sym) => {
          state.watch = state.watch.filter((w) => w.id !== sym.id);
          persist();
          renderWatch();
        },
      }));
    }
  };

  const doSearch = debounce(async () => {
    const q = input.value.trim();
    resultWrap.innerHTML = '';
    if (!q) return;
    resultWrap.appendChild(sectionTitle('搜索结果'));
    const loading = el('div', 'empty', '搜索中…');
    resultWrap.appendChild(loading);
    try {
      const list = await searchSymbols(q);
      resultWrap.innerHTML = '';
      resultWrap.appendChild(sectionTitle(`搜索结果（${list.length}）`));
      if (!list.length) {
        resultWrap.appendChild(el('div', 'empty', '没有找到，试试代码或拼音'));
        return;
      }
      for (const s of list) {
        const inWatch = state.watch.some((w) => w.id === s.id);
        resultWrap.appendChild(symbolRow(s, {
          onPick: (sym) => { pickSymbol(sym); closeSheet(); },
          onAdd: inWatch ? null : (sym) => {
            state.watch = [sym, ...state.watch.filter((w) => w.id !== sym.id)];
            persist();
            renderWatch();
            flash(`已添加 ${sym.name}`);
            doSearch();
          },
        }));
      }
    } catch (e) {
      resultWrap.innerHTML = '';
      resultWrap.appendChild(el('div', 'empty', `搜索失败：${e.message || ''}`));
    }
  }, 280);

  input.addEventListener('input', doSearch);
  renderWatch();
  setTimeout(() => { if (window.innerWidth > 380) input.focus(); }, 260);
}

function pickSymbol(sym) {
  state.symbol = sym;
  state.interval = intervalsFor(sym.kind).includes(state.interval) ? state.interval : '1d';
  state.bars = [];
  persist();
  applyTheme();
  renderTFBar();
  load({ reset: true });
}

/* ---------- 周期 ---------- */

function buildTFSheet(root) {
  root.appendChild(el('h3', '', '选择周期'));
  const grid = el('div', 'grid');
  const list = intervalsFor(state.symbol.kind);
  for (const id of INTERVALS) {
    const btn = el('button', id === state.interval ? 'on' : '', id.label);
    btn.type = 'button';
    if (!list.includes(id.id)) {
      btn.disabled = true;
      btn.title = '该市场不支持此周期';
    }
    btn.addEventListener('click', () => {
      state.interval = id.id;
      persist();
      renderTFBar();
      load({ reset: true });
      closeSheet();
    });
    grid.appendChild(btn);
  }
  root.appendChild(grid);
  root.appendChild(el('div', 'foot-note', '加密：1m~1W；A股/美股：1m~月线。分钟线历史长度由数据源决定（东财通常近 5 个交易日）。'));
}

/* ---------- 指标 ---------- */

function buildIndicatorSheet(root) {
  root.appendChild(el('h3', '', '指标'));
  root.appendChild(el('div', 'foot-note', '主图叠加：MA/EMA/BOLL/VWAP/VRVP/CHN-RMA/VOL；副图：MACD/RSI/KDJ/ATR。点名称可改参数。'));

  const listWrap = el('div');
  root.appendChild(listWrap);

  const activeCount = (id) => state.indicators.filter((i) => i.id === id && i.on !== false).length;

  const render = () => {
    listWrap.innerHTML = '';
    for (const id of IND_ORDER) {
      const def = IND[id];
      const instances = state.indicators.filter((i) => i.id === id);
      const on = instances.some((i) => i.on !== false);
      const row = el('div', `ind-row${on ? '' : ' off'}`);

      const name = el('div', 'i-name');
      name.innerHTML = `<b>${def.name}</b><span>${def.desc}${instances.length && on ? ` · ${instances.filter((i) => i.on !== false).map((i) => IND[id].label({ ...Object.fromEntries(def.params.map((p) => [p.k, p.def])), ...i.params })).join(' / ')}` : ''}</span>`;
      name.addEventListener('click', () => {
        const active = instances.some((i) => i.on !== false);
        // 没开就先开，开了才进参数页；否则「点一下名字」会静默把指标加上并弹参数，很怪
        if (!active || !def.params.length) { toggleIndicator(id); render(); return; }
        buildParamEditor(root, id, instances);
      });
      row.appendChild(name);
      row.appendChild(el('span', 'i-pane', def.pane === 'sub' ? '副图' : '主图'));

      const sw = el('div', `sw${on ? ' on' : ''}`);
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleIndicator(id);
        render();
      });
      row.appendChild(sw);
      listWrap.appendChild(row);
    }
  };

  render();
  root.appendChild(el('div', 'foot-note', '同一种指标可加多组（例如 MA7 与 MA25 分开调参）：点名称进入参数页后可「再加一组」。'));
}

function toggleIndicator(id) {
  const instances = state.indicators.filter((i) => i.id === id);
  if (!instances.length) {
    const def = IND[id];
    state.indicators.push({
      key: uid(id.toLowerCase()),
      id,
      on: true,
      params: Object.fromEntries(def.params.map((p) => [p.k, p.def])),
    });
  } else {
    const on = instances.some((i) => i.on !== false);
    state.indicators = state.indicators.map((i) => (i.id === id ? { ...i, on: !on } : i));
  }
  persist();
  recompute();
}

function buildParamEditor(root, id, instances) {
  const def = IND[id];
  const inst = (instances.find((i) => i.on !== false) || instances[0] || {
    key: uid(id.toLowerCase()),
    id,
    on: true,
    params: Object.fromEntries(def.params.map((p) => [p.k, p.def])),
  });
  if (!instances.length) state.indicators.push(inst);

  root.innerHTML = '';
  const head = el('div', 'row');
  const back = el('button', 'r-act', '‹');
  back.type = 'button';
  back.style.fontSize = '22px';
  back.addEventListener('click', () => { root.innerHTML = ''; buildIndicatorSheet(root); });
  head.appendChild(back);
  const title = el('div', 'r-main');
  title.appendChild(el('div', 'r-title', `${def.name} 参数`));
  title.appendChild(el('div', 'r-sub', def.desc));
  head.appendChild(title);
  root.appendChild(head);

  const params = { ...inst.params };
  for (const p of def.params) {
    const row = el('div', 'param');
    row.appendChild(el('div', 'p-label', p.label));
    const stepper = el('div', 'stepper');
    const minus = el('button', '', '−');
    const val = el('span', '', String(params[p.k] ?? p.def));
    const plus = el('button', '', '+');
    minus.type = 'button';
    plus.type = 'button';
    const setVal = (v) => {
      const nv = clamp(Number(v.toFixed(4)), p.min, p.max);
      params[p.k] = nv;
      val.textContent = String(nv);
      inst.params = { ...params };
      persist();
      recompute();
    };
    minus.addEventListener('click', () => setVal(Number(params[p.k] ?? p.def) - p.step));
    plus.addEventListener('click', () => setVal(Number(params[p.k] ?? p.def) + p.step));
    stepper.appendChild(minus);
    stepper.appendChild(val);
    stepper.appendChild(plus);
    row.appendChild(stepper);
    root.appendChild(row);
  }

  const addRow = el('div', 'row');
  addRow.appendChild(el('div', 'r-main', '<div class="r-title">再加一组</div><div class="r-sub">同一指标用不同参数各画一条</div>'));
  addRow.addEventListener('click', () => {
    state.indicators.push({
      key: uid(id.toLowerCase()),
      id,
      on: true,
      params: { ...Object.fromEntries(def.params.map((p) => [p.k, p.def])) },
    });
    persist();
    recompute();
    flash('已添加一组');
    root.innerHTML = '';
    buildIndicatorSheet(root);
  });
  root.appendChild(addRow);

  const delRow = el('div', 'row');
  delRow.appendChild(el('div', 'r-main', '<div class="r-title" style="color:var(--danger)">移除该指标</div>'));
  delRow.addEventListener('click', () => {
    state.indicators = state.indicators.filter((i) => i.key !== inst.key);
    persist();
    recompute();
    root.innerHTML = '';
    buildIndicatorSheet(root);
  });
  root.appendChild(delRow);
}

/* ---------- 设置 ---------- */

function buildSettingsSheet(root) {
  root.appendChild(el('h3', '', '设置'));

  const segRow = (label, options, current, onPick) => {
    const row = el('div', 'row');
    row.appendChild(el('div', 'r-main', `<div class="r-title">${label}</div>`));
    const seg = el('div', 'seg');
    for (const [val, text] of options) {
      const b = el('button', val === current ? 'on' : '', text);
      b.type = 'button';
      b.addEventListener('click', () => {
        onPick(val);
        [...seg.children].forEach((c) => c.classList.remove('on'));
        b.classList.add('on');
      });
      seg.appendChild(b);
    }
    row.appendChild(seg);
    return row;
  };

  root.appendChild(segRow('主题', [['dark', '深色'], ['light', '浅色']], state.prefs.theme, (v) => {
    state.prefs.theme = v;
    persist();
    applyTheme();
  }));

  root.appendChild(segRow('涨跌配色', [['auto', '自动'], ['green', '绿涨'], ['red', '红涨']], state.prefs.upDown, (v) => {
    state.prefs.upDown = v;
    persist();
    applyTheme();
  }));

  const switchRow = (label, sub, value, onChange) => {
    const row = el('div', 'row');
    const main = el('div', 'r-main');
    main.appendChild(el('div', 'r-title', label));
    if (sub) main.appendChild(el('div', 'r-sub', sub));
    row.appendChild(main);
    const sw = el('div', `sw${value ? ' on' : ''}`);
    sw.addEventListener('click', () => {
      const nv = !sw.classList.contains('on');
      sw.classList.toggle('on', nv);
      onChange(nv);
    });
    row.appendChild(sw);
    return row;
  };

  root.appendChild(switchRow('对数坐标', '长周期看趋势时更直观', state.prefs.log, (v) => {
    state.prefs.log = v;
    persist();
    applyTheme();
  }));
  root.appendChild(switchRow('显示网格', '', state.prefs.grid, (v) => {
    state.prefs.grid = v;
    persist();
    applyTheme();
  }));

  const cacheRow = rowButton({
    title: '清除离线缓存',
    sub: '只删除本机缓存的 K 线，不影响自选',
    right: el('div', 'r-val', '清理'),
    onClick: () => { clearCache(); flash('缓存已清除'); },
  });
  root.appendChild(cacheRow);

  const resetRow = rowButton({
    title: '恢复默认指标',
    sub: 'MA7 / MA25 / VOL',
    right: el('div', 'r-val', '重置'),
    onClick: () => {
      state.indicators = DEFAULT_INDICATORS.map((i) => ({ ...i, params: { ...i.params } }));
      persist();
      recompute();
      flash('已恢复默认指标');
    },
  });
  root.appendChild(resetRow);

  root.appendChild(el('div', 'foot-note', `数据源：加密走 Binance / Gate / OKX 自动兜底；A股、美股、指数、港股走东方财富。<br>行情仅供研究，不构成投资建议。`));
  root.appendChild(el('div', 'foot-note', '版本 1.0 · 手势：单指拖动平移，双指捏合缩放，长按看十字光标，双击复位。'));
}

/* ---------------- 事件绑定 ---------------- */

document.querySelectorAll('#tabbar button').forEach((b) => {
  b.addEventListener('click', () => {
    const kind = b.dataset.sheet;
    if (sheetKind === kind && sheet.classList.contains('on')) closeSheet();
    else openSheet(kind);
  });
});

$('#btnSym').addEventListener('click', () => openSheet('symbol'));
$('#btnRefresh').addEventListener('click', () => load({ refresh: true }));

scrim.addEventListener('click', closeSheet);

// 下拉关闭
sheet.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.sheet-grip') && !e.target.closest('.sheet-body')) return;
  const fromBody = Boolean(e.target.closest('.sheet-body'));
  // 内容区已经滚动了就别抢手势，否则列表根本滑不动
  if (fromBody && sheetBody.scrollTop > 2) return;
  dragState = { y0: e.clientY, dy: 0, fromBody };
});
sheet.addEventListener('pointermove', (e) => {
  if (!dragState) return;
  const dy = e.clientY - dragState.y0;
  if (dragState.fromBody && dy < 0) return;
  if (dy <= 0) return;
  dragState.dy = dy;
  sheet.style.transform = `translateY(${dy}px)`;
  sheet.style.transition = 'none';
});
sheet.addEventListener('pointerup', () => {
  if (!dragState) return;
  const { dy } = dragState;
  dragState = null;
  sheet.style.transition = '';
  sheet.style.transform = '';
  if (dy > 90) closeSheet();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    poll();
    schedulePoll();
  }
});

window.addEventListener('resize', () => chart.resize());
if (window.ResizeObserver) {
  new ResizeObserver(() => chart.resize()).observe(wrap);
}

/* ---------------- 启动 ---------------- */

function boot() {
  // 分享码：首次从链接带入后长期保存，主屏幕启动时也能通过代理鉴权
  const sc = new URLSearchParams(location.search).get('sharecode');
  if (sc) {
    try { localStorage.setItem('tl.sc', sc); } catch { /* ignore */ }
  }
  let stored = sc;
  if (!stored) {
    try { stored = localStorage.getItem('tl.sc'); } catch { /* ignore */ }
  }
  setShareCode(stored || '');

  // 上次停在不支持的周期（例如 A股 60m 切到加密）时回落到默认，避免开屏就是空图
  if (!intervalsFor(state.symbol.kind).includes(state.interval)) {
    state.interval = state.symbol.kind === 'crypto' ? '1h' : '1d';
  }
  applyTheme();
  renderTFBar();
  updateHeader();
  load({ reset: true });
  schedulePoll();

  setTimeout(() => hintEl.classList.add('hide'), 7000);

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* 离线能力失败不影响使用 */ });
  }

  // 调试口子：桌面端用 devtools 排查时能直接看图表状态
  window.__tl = { chart, state };
}

boot();
