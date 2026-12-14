/* Pine 编辑器（底部抽屉）
 *
 * 形态对齐 TradingView：横向铺满图表下方，高度可拖、可记忆（tl.pine.h）。
 * 编辑器是「高亮层 + 透明 textarea」的经典做法：零依赖、不引 CodeMirror，
 * 也不需要改 CSP。行号槽与高亮层共用同一个滚动容器，textarea 负责输入与光标。
 *
 * 与右侧槽位无关（它是底部的，不参与 syncRightSlot 的互斥），但展开时会把 .stage 压矮，
 * 图表自己的 ResizeObserver 会重算画布，所以只需改高度即可。
 */

import {
  listScripts, getScript, saveScript, deleteScript, subscribe, typeOf,
  scriptIdOfType, trackChart, start as startEngine,
} from './pineEngine.js';

const KEY_H = 'tl.pine.h';
const KEY_LAST = 'tl.pine.last';

const TEMPLATE = `//@version=5
indicator("我的指标", overlay=true)

len = input.int(20, "周期", minval=2)
src = input.source(close, "源")

fast = ta.ema(src, len)
slow = ta.ema(src, len * 2)

plot(fast, "快线", color=color.new(color.blue, 0), linewidth=2)
plot(slow, "慢线", color=color.new(color.orange, 0))
fill(plot(fast, "f1", display=display.none), plot(slow, "f2", display=display.none), color.new(color.blue, 90))

plotshape(ta.crossover(fast, slow), "金叉", shape.triangleup, location.belowbar, color.green, size=size.tiny)
plotshape(ta.crossunder(fast, slow), "死叉", shape.triangledown, location.abovebar, color.red, size=size.tiny)
`;

const KEYWORDS = new Set([
  'var', 'varip', 'if', 'else', 'for', 'to', 'by', 'while', 'switch', 'case', 'default',
  'break', 'continue', 'return', 'and', 'or', 'not', 'true', 'false', 'na',
  'type', 'method', 'import', 'export', 'series', 'simple', 'const', 'input', 'float',
  'int', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'array', 'matrix', 'map',
]);

const NAMESPACES = new Set([
  'ta', 'math', 'str', 'array', 'matrix', 'map', 'table', 'label', 'line', 'box', 'polyline',
  'color', 'input', 'request', 'strategy', 'syminfo', 'timeframe', 'barstate', 'session',
  'alert', 'runtime', 'plot', 'hline', 'fill', 'bgcolor', 'plotshape', 'plotchar', 'plotarrow',
  'plotcandle', 'plotbar', 'display', 'shape', 'location', 'size', 'format', 'currency',
  'scale', 'position', 'linefill', 'chart', 'time', 'dayofweek', 'adjustment', 'barmerge',
]);

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* 单行高亮：注释 / 字符串 / 数字 / 命名空间+成员 / 关键字 / 运算符。
 * 顺序即优先级，注释与字符串先吃掉，避免里面的关键字被二次上色。 */
function highlightLine(line) {
  const out = [];
  let i = 0;
  const n = line.length;
  const re = /(\/\/.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)|([+\-*/%<>=!?:]+)|(\s+)|(.)/y;
  while (i < n) {
    re.lastIndex = i;
    const m = re.exec(line);
    if (!m) { out.push(esc(line.slice(i))); break; }
    i = re.lastIndex;
    const [tok, comment, str, num, ident, op, space, other] = m;
    if (comment) out.push(`<span class="pn-c">${esc(comment)}</span>`);
    else if (str) out.push(`<span class="pn-s">${esc(str)}</span>`);
    else if (num) out.push(`<span class="pn-n">${esc(num)}</span>`);
    else if (ident) {
      const dot = ident.indexOf('.');
      const head = dot > 0 ? ident.slice(0, dot) : ident;
      if (dot > 0 && NAMESPACES.has(head)) {
        out.push(`<span class="pn-b">${esc(ident)}</span>`);
      } else if (KEYWORDS.has(ident)) {
        out.push(`<span class="pn-k">${esc(ident)}</span>`);
      } else if (NAMESPACES.has(ident)) {
        out.push(`<span class="pn-b">${esc(ident)}</span>`);
      } else {
        out.push(esc(ident));
      }
    } else if (op) out.push(`<span class="pn-o">${esc(op)}</span>`);
    else if (space) out.push(space);
    else out.push(esc(other || tok));
  }
  return out.join('') || '&nbsp;';
}

export function createPineEditor(opts = {}) {
  const root = document.getElementById('pineDrawer');
  const noop = {
    toggle() {}, open() {}, close() {}, isOpen: () => false,
    addCurrent() {}, bindChart() {},
  };
  if (!root) return noop;

  const getChart = opts.getChart || (() => null);
  const onOpenChange = typeof opts.onOpenChange === 'function' ? opts.onOpenChange : () => {};

  const $ = (sel) => root.querySelector(sel);
  const selScript = $('#pnScript');
  const ta = $('#pnCode');
  const hl = $('#pnHl');
  const gutter = $('#pnGutter');
  const consoleBox = $('#pnConsole');
  const nameInput = $('#pnName');
  const runBtn = $('#pnRun');
  const addBtn = $('#pnAdd');

  let opened = false;
  let currentId = null;
  let unsub = null;
  const chartBindings = new WeakMap();

  /* ---------- 渲染 ---------- */

  function renderList() {
    const list = listScripts();
    selScript.innerHTML = '';
    for (const s of list) {
      const o = document.createElement('option');
      o.value = s.id;
      o.textContent = s.name;
      if (s.id === currentId) o.selected = true;
      selScript.appendChild(o);
    }
    if (!list.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = '（暂无脚本）';
      selScript.appendChild(o);
    }
  }

  function paint() {
    const src = ta.value;
    const lines = src.split('\n');
    hl.innerHTML = lines.map(highlightLine).join('\n');
    let g = '';
    for (let i = 1; i <= lines.length; i += 1) g += `${i}\n`;
    gutter.textContent = g;
    syncScroll();
  }

  function syncScroll() {
    hl.scrollTop = ta.scrollTop;
    hl.scrollLeft = ta.scrollLeft;
    gutter.scrollTop = ta.scrollTop;
  }

  function log(kind, text) {
    const row = document.createElement('div');
    row.className = `pn-log ${kind}`;
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    const ss = String(t.getSeconds()).padStart(2, '0');
    row.textContent = `${hh}:${mm}:${ss}  ${text}`;
    consoleBox.appendChild(row);
    while (consoleBox.childElementCount > 200) consoleBox.removeChild(consoleBox.firstChild);
    consoleBox.scrollTop = consoleBox.scrollHeight;
  }

  function loadScript(id) {
    const s = getScript(id);
    currentId = s ? s.id : null;
    if (s) {
      ta.value = s.source || '';
      nameInput.value = s.name || '';
      try { localStorage.setItem(KEY_LAST, s.id); } catch { /* ignore */ }
    } else {
      ta.value = '';
      nameInput.value = '';
    }
    // 换脚本一律回到首行：textarea 的 scrollTop 会留着上一个脚本的位置，
    // 不重置的话打开就停在中间，像是脚本被截断了
    ta.scrollTop = 0;
    ta.scrollLeft = 0;
    renderList();
    paint();
    syncButtons();
    bindActiveChart();
  }

  function syncButtons() {
    const on = !!currentId;
    runBtn.disabled = !on;
    addBtn.disabled = !on;
    const chart = getChart();
    addBtn.classList.toggle('on', !!(on && chart && onChart(chart, currentId)));
  }

  function onChart(chart, id) {
    const t = typeOf(id);
    return (chart.indicators || []).some((i) => i.type === t);
  }

  /* ---------- 图表联动 ---------- */

  /** 打开抽屉/切脚本后：把当前图表登记给引擎（每张图只登记一次） */
  function bindActiveChart() {
    const chart = getChart();
    if (!chart) return;
    if (!chartBindings.has(chart)) {
      const off = trackChart(chart);
      chartBindings.set(chart, off);
    }
    startEngine();
  }

  function commit() {
    if (!currentId) return null;
    const s = getScript(currentId);
    if (!s) return null;
    const name = (nameInput.value || '').trim() || s.name || '未命名脚本';
    if (s.source !== ta.value || s.name !== name) {
      return saveScript({ id: currentId, source: ta.value, name });
    }
    return s;
  }

  function run() {
    const chart = getChart();
    const s = commit();
    if (!s) return;
    renderList();
    if (!chart) { log('warn', '当前没有激活的图表'); return; }
    bindActiveChart();
    log('info', `运行「${s.name}」…`);
    const inst = (chart.indicators || []).find((i) => i.type === typeOf(s.id));
    if (!inst) {
      const added = chart.addIndicator(typeOf(s.id), instParamsOf(s));
      log(added ? 'ok' : 'warn', added ? '已添加到当前图表' : '添加失败：指标类型未注册');
    } else {
      inst.__pineBarsKey = '';
      if (opts.persist) opts.persist();
    }
    syncButtons();
  }

  function instParamsOf(s) {
    const out = {};
    for (const d of (s.paramsDef || [])) {
      out[d.key] = d.def;
      if (s.inputs && s.inputs[d.key] !== undefined) out[d.key] = s.inputs[d.key];
    }
    return out;
  }

  function addToChart() {
    const chart = getChart();
    const s = commit();
    if (!s || !chart) return;
    bindActiveChart();
    const t = typeOf(s.id);
    const exist = (chart.indicators || []).find((i) => i.type === t);
    if (exist) {
      log('info', '该脚本已在图上（改完代码点「运行」即可刷新）');
      return;
    }
    const added = chart.addIndicator(t, instParamsOf(s));
    if (added) {
      log('ok', `已添加「${s.name}」到图表`);
      if (opts.persist) opts.persist();
    } else {
      log('error', '添加失败：脚本还没成功编译过（先点「运行」让参数生成）');
    }
    syncButtons();
  }

  /* ---------- 开关 ---------- */

  function applyHeight(h) {
    const v = Math.max(180, Math.min(h, Math.max(240, window.innerHeight - 260)));
    root.style.height = `${v}px`;
    // 让 .grid 的底边让出抽屉高度（见 app.css 的 .stage.pine-open）
    const stage = root.parentElement;
    if (stage) stage.style.setProperty('--pine-h', `${v}px`);
    try { localStorage.setItem(KEY_H, String(v)); } catch { /* ignore */ }
    requestAnimationFrame(() => {
      for (const e of (opts.allCharts ? opts.allCharts() : [])) {
        if (e && e.chart && e.chart.resize) e.chart.resize();
      }
    });
  }

  function setOpen(next) {
    if (opened === next) return;
    opened = next;
    root.classList.toggle('show', opened);
    root.setAttribute('aria-hidden', String(!opened));
    const stage = root.parentElement;
    if (stage) stage.classList.toggle('pine-open', opened);
    if (stage && !opened) stage.style.setProperty('--pine-h', '0px');
    if (opened) {
      bindActiveChart();
      const last = (() => { try { return localStorage.getItem(KEY_LAST); } catch { return null; } })();
      const list = listScripts();
      if (!list.length) {
        const s = saveScript({ name: '我的第一个指标', source: TEMPLATE, overlay: true });
        loadScript(s.id);
        log('info', '已创建示例脚本，点「运行」看效果');
      } else {
        loadScript(currentId || (last && getScript(last) ? last : list[0].id));
      }
      setHeightFromStore();
      // focus 会把光标带到最后一行并顺带滚动，所以聚焦后再把视口拉回首行
      setTimeout(() => {
        ta.focus();
        ta.setSelectionRange(0, 0);
        ta.scrollTop = 0;
        ta.scrollLeft = 0;
        syncScroll();
      }, 30);
    }
    onOpenChange(opened);
    syncButtons();
  }

  function setHeightFromStore() {
    let h = 340;
    try { const v = Number(localStorage.getItem(KEY_H)); if (Number.isFinite(v) && v > 0) h = v; } catch { /* ignore */ }
    applyHeight(h);
  }

  /* ---------- 事件 ---------- */

  ta.addEventListener('input', () => { paint(); });
  ta.addEventListener('scroll', syncScroll);
  ta.addEventListener('keydown', (e) => {
    // Tab 缩进；⌘/Ctrl+Enter 运行
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart, en = ta.selectionEnd;
      ta.value = `${ta.value.slice(0, s)}    ${ta.value.slice(en)}`;
      ta.selectionStart = ta.selectionEnd = s + 4;
      paint();
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      run();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    }
  });

  selScript.addEventListener('change', () => {
    if (selScript.value) loadScript(selScript.value);
  });

  nameInput.addEventListener('change', () => { commit(); renderList(); });

  runBtn.addEventListener('click', run);
  addBtn.addEventListener('click', addToChart);

  $('#pnNew').addEventListener('click', () => {
    const s = saveScript({ name: `脚本 ${listScripts().length + 1}`, source: TEMPLATE, overlay: true });
    loadScript(s.id);
    log('info', '已新建脚本');
  });

  $('#pnDel').addEventListener('click', () => {
    if (!currentId) return;
    const s = getScript(currentId);
    if (!s) return;
    if (!window.confirm(`删除脚本「${s.name}」？图表上的实例会一起移除。`)) return;
    const chart = getChart();
    if (chart) {
      for (const inst of (chart.indicators || [])) {
        if (scriptIdOfType(inst.type) === s.id) chart.removeIndicator(inst.key);
      }
    }
    deleteScript(s.id);
    currentId = null;
    const list = listScripts();
    if (list.length) loadScript(list[0].id);
    else { ta.value = ''; nameInput.value = ''; paint(); }
    log('info', '已删除');
  });

  $('#pnClose').addEventListener('click', () => setOpen(false));

  // 高度拖拽：顶部 6px 的把手
  const grip = $('#pnGrip');
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = root.getBoundingClientRect().height;
    grip.setPointerCapture(e.pointerId);
    const move = (ev) => applyHeight(startH + (startY - ev.clientY));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });

  unsub = subscribe((ev) => {
    if (!ev || ev.id !== currentId) return;
    if (ev.type === 'run') log('info', '编译中…');
    else if (ev.type === 'ok') {
      const n = (ev.payload && ev.payload.series ? ev.payload.series.length : 0)
        + (ev.payload && ev.payload.lines ? ev.payload.lines.length : 0);
      const warn = ev.payload && ev.payload.warnings && ev.payload.warnings.length
        ? ` · 警告 ${ev.payload.warnings.length}` : '';
      log('ok', `完成：${n} 条输出 · ${ev.ms}ms${warn}`);
      for (const w of (ev.payload.warnings || []).slice(0, 3)) log('warn', w);
      const st = ev.payload && ev.payload.meta && ev.payload.meta.strategy;
      if (st) {
        const f = st.perf || {};
        const fmt = (v) => (Number(v) || 0).toFixed(2);
        log('info', `回测：${f.total || 0} 笔 · 盈 ${f.win || 0} / 亏 ${f.loss || 0}`
          + ` · 净利 ${fmt(f.netprofit)} · 权益 ${fmt(f.equity)}`);
      }
      syncButtons();
    } else if (ev.type === 'error') log('error', ev.message);
    else if (ev.type === 'meta') log('info', `参数 ${ev.defs.length} 项${ev.overlay ? ' · 主图' : ' · 副图'}`);
  });

  window.addEventListener('beforeunload', () => { if (unsub) unsub(); });

  renderList();
  paint();
  return {
    toggle: () => setOpen(!opened),
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen: () => opened,
    addCurrent: () => { if (opened) addToChart(); },
    bindChart: () => bindActiveChart(),
    refreshButtons: syncButtons,
    loadTemplate: (src, name) => {
      const s = saveScript({ name: name || '导入脚本', source: src, overlay: true });
      setOpen(true);
      loadScript(s.id);
    },
  };
}
