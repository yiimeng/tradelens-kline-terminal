/* 右侧策略面板：两种模式 + 策略单管理。
 *
 *   回测模式：参数 → 在历史 K 线上画线 + 标注买卖点（strategies.js，只做标注）。
 *   模拟盘模式：用模拟资金创建「活」的策略单（strategyLive.js），挂单线常驻图上，
 *              点击某张单只看它自己的买卖点；同策略可开多单，靠编号/名称/颜色区分。
 *
 * 职责边界：只做 UI 与调度。计算在两个纯函数引擎里，画图在 chart.js。
 * 面板占 .workspace 右侧槽位（与自选列表同一位、与战场互斥），展开时自选让位，
 * .stage 由 flex 自动收窄。
 */
import {
  STRATEGIES, STRATEGY_ORDER, runStrategy,
  strategyDefaults, normalizeStrategyParams,
  requiredCapital, MAX_VISIBLE_LEVELS,
} from './strategies.js';
import {
  createOrder, advanceOrder, stopOrder, orderStats, orderLines, orderView,
  renumberOrders, orderCycles, ORDER_PALETTE,
  editAddOrder, resetAddOrder, markAddFilled, unfillManualAdd,
  editTakeProfit, resetTakeProfit, snapshotOrder, restoreOrderSnapshot,
  addExtraOrder, removeExtraOrder, deleteAddOrder, restoreAddOrder,
  sellProfitableLayer, layerSellQuote,
} from './strategyLive.js';
import { el, loadLS, saveLS, throttle, clamp, fmtPrice, fmtQty } from './util.js';
import { plannedLines as planLines, chartPreviewLines } from './strategyPreview.js';
import {
  generateStrategy, buildContext, installSpec, hydrateAiStrategies,
  probe, removeSaved, levelList, describeSpec, loadCfg, saveCfg, checkBase,
} from './aiStrategy.js';

const LS_KEY = 'tl.strategy.v1';
const ORDERS_KEY = `${LS_KEY}.orders`;

const fmtMoney = (v, digits = 2) => {
  if (!Number.isFinite(v)) return '--';
  const a = Math.abs(v);
  const n = a >= 1e8 ? `${(v / 1e8).toFixed(2)}亿`
    : a >= 1e4 ? `${(v / 1e4).toFixed(2)}万`
      : v.toFixed(digits);
  return `${v > 0 ? '+' : ''}${n}`;
};
const fmtNum = (v) => (Number.isFinite(v)
  ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '--');
const fmtDate = (t) => {
  if (!Number.isFinite(t)) return '--';
  const d = new Date(t * 1000);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};
const fmtTime = (ms) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
// 占用资金非有限时给一个很大但有限的兜底，避免 cash=Infinity 让资金约束失效
const capitalOf = (p) => {
  const c = requiredCapital(p);
  return Number.isFinite(c) ? c : 1e12;
};
const toStartSec = (v) => {
  if (!v) return 0;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};
const signed = (v, digits = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
const pad2 = (n) => String(n).padStart(2, '0');
/** 秒级时间戳 → 2026/11/17 03:25（统一口径，不再出现「带秒」与「不带秒」两种写法） */
const fmtDT = (t) => {
  if (!Number.isFinite(t)) return '--';
  const d = new Date(t * 1000);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
/** 秒级时间戳 → datetime-local 需要的本地时间字符串 */
const toLocalInput = (t) => {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const lastPriceOf = (chart) => {
  if (!chart || !chart.bars || !chart.bars.length) return NaN;
  return Number.isFinite(chart.livePrice) ? chart.livePrice : chart.bars[chart.bars.length - 1].c;
};

/** 把某个信号滚到视口中间（点成交列表时定位） */
function focusAt(chart, i) {
  if (!chart || !chart.bars.length) return;
  const ts = chart.timeScale;
  const n = chart.bars.length;
  ts.rightOffset = chart.plotW / (2 * ts.barSpacing) - 0.5 - (n - 1 - i);
  ts.clampOffset();
  chart.render();
  chart.renderOverlay();
}

export function createStrategyPanel(opts = {}) {
  const root = document.getElementById('strategyPanel');
  const btn = document.getElementById('btnStrategy');
  const noop = {
    toggle() {}, open() {}, close() {}, isOpen: () => false,
    refresh() {}, apply() {}, getResult: () => null, getOrders: () => [],
  };
  if (!root || !btn) return noop;

  const getChart = opts.getChart || (() => null);
  const getAllCharts = opts.getAllCharts || (() => []);
  const toast = typeof opts.toast === 'function' ? opts.toast : () => {};
  const saved = loadLS(LS_KEY, {}) || {};
  // 先把上次会话保存的 AI 策略重新注册进 STRATEGIES，下拉框才能一次建全
  const aiCount = hydrateAiStrategies();
  const stored = loadLS(ORDERS_KEY, []);
  let orders = Array.isArray(stored) ? stored.filter((o) => o && o.id) : [];
  /* 分屏共享：策略单只有主进程那一份，本窗口只是视图。
   *   - 写者（owner）唯一，负责推进成交（advanceMatching），避免两窗重复撮合；
   *   - 非写者照常建单/改单/删单，改完推上去，写者收到快照后接着推进；
   *   - applyingRemote 期间反向推送会被抑制，防止「远端应用→再推回去」的回声。 */
  let applyingRemote = false;
  let ownerNow = typeof opts.isOwner === 'function' ? !!opts.isOwner() : true;
  // 启动时就按「现存单」重排：已删除的单不占号
  let nextNo = renumberOrders(orders);

  // 右侧槽位默认留给自选列表：策略列只在用户点「策略」时展开，不从上次会话恢复，
  // 否则重开应用就看不到自选了。
  let opened = false;
  let strategyId = STRATEGIES[saved.id] ? saved.id : STRATEGY_ORDER[0];
  let params = normalizeStrategyParams(strategyId, saved.params);
  let showMarks = saved.showMarks !== false;
  let mode = ['backtest', 'create', 'live'].includes(saved.mode) ? saved.mode : 'backtest';
  let showAllLines = saved.showAllLines === true;
  let orderHidden = saved.orderHidden === true;   // 再点同一张策略单：收起图上所有线
  let selectedId = saved.selectedId || (orders[0] && orders[0].id) || null;
  let result = null;
  let ordersDirty = false;            // 焦点在卡片输入框里时挂起列表重建
  let backtestStart = typeof saved.backtestStart === 'string' ? saved.backtestStart : '';
  let inputTimer = 0;

  const persist = () => saveLS(LS_KEY, {
    id: strategyId, params, showMarks, mode,
    showAllLines, orderHidden, selectedId, backtestStart,
  });
  let warnedQuota = false;
  const persistOrders = () => {
    if (!applyingRemote && typeof opts.onOrdersChange === 'function') {
      try { opts.onOrdersChange(JSON.parse(JSON.stringify(orders))); } catch { /* 推送失败不挡住本地操作 */ }
    }
    if (saveLS(ORDERS_KEY, orders)) return;
    if (warnedQuota) return;
    warnedQuota = true;   // 只提示一次，别每根 K 线都弹（共享库仍然在，不会真的丢）
    toast('本地存储已满：策略单以共享库为准（重启后由主进程回填）', 4200);
  };

  /* ------------------------------------------------------------ 骨架 */
  root.innerHTML = '';
  const headTitle = el('span', { text: '策略' });
  const headPnl = el('span', { class: 'sp-head-pnl', text: '—' });
  // 标题栏「策略」右侧：标的下拉框，选中即切换当前图表标的
  const symSelect = el('select', { class: 'sp-sym-select', title: '切换标的' });
  symSelect.addEventListener('click', (e) => e.stopPropagation());
  symSelect.addEventListener('change', () => {
    const picked = symSelect.value;
    if (picked && typeof opts.applySymbol === 'function') opts.applySymbol(picked);
    else apply();
  });
  const head = el('div', { class: 'sp-head' }, [
    headTitle,
    symSelect,
    headPnl,
    el('button', {
      class: 'sp-close', title: '收起策略栏',
      html: '<svg viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      onclick: () => setOpen(false),
    }),
  ]);
  const body = el('div', { class: 'sp-body' });

  // 三段：回测只标注 / 创建用模拟资金建单 / 实盘只看策略单列表
  const modeBtns = {
    backtest: el('button', { text: '回测', 'data-mode': 'backtest' }),
    create: el('button', { text: '创建', 'data-mode': 'create' }),
    live: el('button', { text: '实盘', 'data-mode': 'live' }),
  };
  for (const [k, b] of Object.entries(modeBtns)) {
    b.addEventListener('click', () => {
      if (mode === k) return;
      mode = k;
      syncMode();
      persist();
      apply();
    });
  }
  const modeBox = el('div', { class: 'sp-modes' }, [modeBtns.backtest, modeBtns.create, modeBtns.live]);

  /* -------------------------------------------------------- AI 生成策略
   * 关系定死：AI 只是「生成器」，产物注册成一个策略类型；下方下拉框「当前策略」才是唯一权威。
   * 所以这里不再和下拉框并列抢位置，而是收成一张卡片，生成后自动替换当前策略。 */
  const AI_LAST = 'tl.ai.last';
  const aiSect = el('div', { class: 'sp-ai' });
  const aiCfgBtn = el('button', { class: 'sp-ai-cfg', title: '本机模型接口设置', text: '接口' });
  aiSect.appendChild(el('div', { class: 'sp-ai-top' }, [
    el('div', { class: 'sp-ai-title' }, [
      el('span', { class: 'sp-ai-title-main', text: 'AI 生成策略' }),
      el('span', { class: 'sp-ai-title-sub', text: '生成后自动替换下方「当前策略」' }),
    ]),
    aiCfgBtn,
  ]));
  const aiInput = el('textarea', {
    class: 'sp-ai-input', rows: '2', spellcheck: 'false',
    placeholder: '例如：用 TWO 指标，5 分钟 K 线转强多时买入，转强空时卖出',
  });
  const aiRun = el('button', { class: 'sp-ai-run', text: 'AI 解析' });
  const aiState = el('span', { class: 'sp-ai-state', text: '本机模型 · 约 10 秒' });
  const aiRow = el('div', { class: 'sp-ai-row' }, [aiRun, aiState]);
  const aiCard = el('div', { class: 'sp-ai-card' });

  const aiCfgBox = el('div', { class: 'sp-ai-cfg-box' });
  aiCfgBox.style.display = 'none';
  const aiBaseInp = el('input', { type: 'text', class: 'sp-ai-cfg-inp', spellcheck: 'false' });
  const aiModelInp = el('input', { type: 'text', class: 'sp-ai-cfg-inp', spellcheck: 'false' });
  const aiCfgSave = el('button', { class: 'sp-ai-cfg-save', text: '保存' });
  const aiCfgInfo = el('div', { class: 'sp-ai-cfg-info' });
  aiCfgBox.append(
    el('div', { class: 'sp-ai-cfg-row' }, [el('span', { text: '地址' }), aiBaseInp]),
    el('div', { class: 'sp-ai-cfg-row' }, [el('span', { text: '模型' }), aiModelInp]),
    el('div', { class: 'sp-ai-cfg-row' }, [aiCfgSave, aiCfgInfo]),
  );
  aiSect.append(aiInput, aiRow, aiCfgBox, aiCard);
  // 输入框随内容长高（上限 120px），避免固定 3 行既占地方又不够写
  const growInput = () => {
    aiInput.style.height = 'auto';
    aiInput.style.height = `${Math.min(120, Math.max(46, aiInput.scrollHeight))}px`;
  };
  aiInput.addEventListener('input', growInput);

  // 创建页用不上 AI（AI 策略不能建单），只留一条紧凑入口，不占一整块编辑器
  const aiBanner = el('button', { class: 'sp-ai-banner', type: 'button' }, [
    el('span', { class: 'sp-ai-banner-ico', text: '✦' }),
    el('span', { class: 'sp-ai-banner-txt', text: 'AI 策略仅用于回测 · 去回测生成' }),
    el('span', { class: 'sp-ai-banner-go', text: '→' }),
  ]);
  aiBanner.addEventListener('click', () => {
    mode = 'backtest';
    syncMode();
    persist();
    apply();
    aiInput.focus();
  });

  let aiBusy = false;
  let aiCfgOpen = false;

  // 策略选择（两个模式共用同一套参数；创建策略单时把参数快照进单里）
  const selSect = el('div', { class: 'sp-sect' });
  const sel = el('select', { class: 'sp-select' });
  rebuildStrategySelect(strategyId);
  sel.addEventListener('change', () => {
    strategyId = STRATEGIES[sel.value] ? sel.value : STRATEGY_ORDER[0];
    params = strategyDefaults(strategyId);
    renderParams();
    renderDesc();
    apply();
  });
  selSect.appendChild(el('div', { class: 'sp-inline' }, [
    el('div', { class: 'sp-sect-title', text: '当前策略' }), sel,
  ]));
  // 策略说明默认收成两行，点一下展开：马丁格尔那段有 5 行，全展开会把参数挤到屏幕外
  const desc = el('div', { class: 'sp-desc', title: '点击展开 / 收起说明' });
  desc.addEventListener('click', () => desc.classList.toggle('open'));
  selSect.appendChild(desc);
  // 创建页误选 AI 策略时的提示（带一键切回测）
  const aiNotice = el('div', { class: 'sp-ai-notice' });
  selSect.appendChild(aiNotice);

  // 参数区
  const paramSect = el('div', { class: 'sp-sect' });
  const paramTitle = el('div', { class: 'sp-sect-title', text: '参数' });
  paramSect.appendChild(paramTitle);
  const paramBox = el('div', { class: 'sp-params' });
  paramSect.appendChild(paramBox);
  const showCb = el('input', { type: 'checkbox' });
  showCb.checked = showMarks;
  showCb.addEventListener('change', () => { showMarks = showCb.checked; apply(); });
  const toggleLabel = el('label', { class: 'sp-toggle' }, [showCb, el('span', { text: '显示买卖点' })]);
  const resetBtn = el('button', { class: 'btn-ghost sp-reset', text: '恢复默认' });
  resetBtn.addEventListener('click', () => {
    params = strategyDefaults(strategyId);
    renderParams();
    apply();
  });
  paramSect.appendChild(el('div', { class: 'sp-actions' }, [toggleLabel, resetBtn]));

  // 回测专属：开始时间（留空＝全量）
  const btSect = el('div', { class: 'sp-sect' });
  btSect.appendChild(el('div', { class: 'sp-sect-title', text: '回测范围' }));
  const startInp = el('input', { type: 'datetime-local', class: 'sp-start-input', value: backtestStart });
  startInp.addEventListener('input', () => {
    backtestStart = startInp.value;
    persist();
    clearTimeout(inputTimer);
    inputTimer = setTimeout(apply, 140);
  });
  const startClear = el('button', { class: 'btn-ghost sp-start-clear', text: '全部' });
  startClear.addEventListener('click', () => {
    backtestStart = '';
    startInp.value = '';
    persist();
    apply();
  });
  btSect.appendChild(el('div', { class: 'sp-param', title: '只回测该时间之后的 K 线；留空＝从最早一根开始' }, [
    el('div', { class: 'sp-p-label', text: '开始时间' }),
    el('div', { class: 'sp-start-row' }, [startInp, startClear]),
  ]));
  // 请求起点早于图表现有数据时，在提示行里给一个「对齐到最早一根」的动作，
  // 而不是再往那行塞第三个按钮（面板只有 280px，塞不下）
  const btHintText = el('span', { class: 'sp-p-hint-txt' });
  const btAlign = el('button', {
    class: 'sp-p-hint-act', type: 'button', text: '对齐到最早一根',
    title: '把开始时间改成当前图表的第一根 K 线',
  });
  btAlign.style.display = 'none';
  btAlign.addEventListener('click', () => {
    const chart = getChart();
    if (!chart || !chart.bars.length) return;
    backtestStart = toLocalInput(chart.bars[0].t);
    startInp.value = backtestStart;
    persist();
    apply();
  });
  const btHint = el('div', { class: 'sp-p-hint' }, [btHintText, btAlign]);
  btSect.appendChild(btHint);

  // 「创建」与「实盘」共用容器：按模式显示不同板块
  const liveSect = el('div', { class: 'sp-sect' });
  const liveTitle = el('div', { class: 'sp-sect-title', text: '创建策略单' });
  liveSect.appendChild(liveTitle);
  // 占用资金：按当前新单参数自动算，不需手填
  const fundValue = el('div', { class: 'sp-fund-value', text: '—' });
  const fundUnit = el('span', { class: 'sp-unit', text: 'USDT' });
  const fundRow = el('div', {
    class: 'sp-param',
    title: '按当前新单参数跑满所有层预估的最大占用资金（含买入手续费），自动计算，无需填写',
  }, [
    el('div', { class: 'sp-p-label', text: '占用资金' }),
    el('div', { class: 'sp-p-input' }, [fundValue, fundUnit]),
  ]);
  liveSect.appendChild(fundRow);
  // 「预览」= 把所有策略单的挂单线一次性叠加到 K 线上，一眼看清；**不是**跑回测
  const previewBtn = el('button', {
    class: 'sp-preview', text: '预览',
    title: '按当前新单参数把全部计划挂单画在 K 线上并列成清单（已创建的策略单也一起显示）；再点收起',
  });
  previewBtn.addEventListener('click', () => {
    showAllLines = !showAllLines;
    previewBtn.classList.toggle('active', showAllLines);
    persist();
    apply();
  });
  const createBtn = el('button', { class: 'sp-create', text: '+ 创建策略单' });
  createBtn.addEventListener('click', createNewOrder);
  const createRow = el('div', { class: 'sp-create-row' }, [previewBtn, createBtn]);
  liveSect.appendChild(createRow);
  const ordersBox = el('div', { class: 'sp-orders' });
  // 焦点离开列表后补一次重建（等一拍：焦点可能在卡片内的输入框之间移动）
  ordersBox.addEventListener('focusout', () => {
    setTimeout(() => {
      const ae = document.activeElement;
      if (ordersDirty && !(ae && ordersBox.contains(ae))) {
        ordersDirty = false;
        apply();
      }
    }, 0);
  });
  liveSect.appendChild(ordersBox);
  const previewBox = el('div', { class: 'sp-preview-list' });
  liveSect.appendChild(previewBox);

  // 统计 / 成交列表 / 说明
  const statSect = el('div', { class: 'sp-sect' });
  const statTitle = el('div', { class: 'sp-sect-title', text: '回测结果' });
  statSect.appendChild(statTitle);
  const statBox = el('div', { class: 'sp-stats' });
  statSect.appendChild(statBox);

  const tradeSect = el('div', { class: 'sp-sect' });
  const ttLabel = el('span', { class: 'sp-tt-label', text: '买卖点' });
  const ttSum = el('span', { class: 'sp-tt-sum' });
  const tradeTitle = el('div', { class: 'sp-sect-title sp-trade-title' }, [ttLabel, ttSum]);
  tradeSect.appendChild(tradeTitle);
  const tradeBox = el('div', { class: 'sp-trades' });
  tradeSect.appendChild(tradeBox);

  const histSect = el('div', { class: 'sp-sect' });
  const histTitle = el('div', { class: 'sp-sect-title', text: '历史成交' });
  histSect.appendChild(histTitle);
  const histBox = el('div', { class: 'sp-hist-list' });
  histSect.appendChild(histBox);

  const noteSect = el('div', { class: 'sp-sect' }, [
    el('div', { class: 'sp-legend' }, [
      el('span', { class: 'b' }, [el('i'), el('span', { text: '买入 / 补仓（数字＝层号）' })]),
      el('span', { class: 's' }, [el('i'), el('span', { text: '止盈平仓（数字＝该轮收益率）' })]),
    ]),
  ]);
  const noteText = el('div', { class: 'sp-note' });
  noteSect.appendChild(noteText);

  // 详情三块（概况 / 本单成交 / 历史成交）平时放在这个占位容器里；
  // 实盘点选某张单时整体搬进那张卡片内部展开，卡片顺序保持不变。
  const detailSlot = el('div', { class: 'sp-detail-slot' });
  detailSlot.append(statSect, tradeSect, histSect);
  body.append(modeBox, aiSect, aiBanner, selSect, paramSect, btSect, liveSect, detailSlot, noteSect);
  root.append(head, body);

  // 手工编辑弹层：挂在面板根节点上（不在会被重建的列表里），行情刷新不会打断输入
  const editor = el('div', { class: 'sp-edit-pop' });
  editor.style.display = 'none';
  root.appendChild(editor);
  let editorCleanup = null;

  /* ------------------------------------------------------------ 顶栏 */
  /** 下拉框选项只在「标的列表 / 当前标的」变化时重建，避免每次刷新把展开的菜单收起 */
  function syncSymbol(chart) {
    if (!chart) return;
    const cur = chart.symbol;
    const list = typeof opts.getSymbols === 'function' ? opts.getSymbols() : [];
    const syms = [cur, ...list.filter((x) => typeof x === 'string' && x !== cur)]
      .filter((x, i, a) => a.indexOf(x) === i);
    const key = `${cur}|${syms.join('|')}`;
    if (symSelect.dataset.key === key) return;
    symSelect.dataset.key = key;
    symSelect.innerHTML = '';
    const label = typeof opts.labelOf === 'function' ? opts.labelOf : (x) => x;
    for (const sym of syms) symSelect.appendChild(el('option', { value: sym, text: label(sym) }));
    symSelect.value = cur;
  }

  function renderHeadBacktest(res) {
    headPnl.className = 'sp-head-pnl';
    headTitle.textContent = '策略';
    if (!res || !res.stats.bars) { headPnl.textContent = '—'; return; }
    headPnl.textContent = `${fmtMoney(res.stats.realizedPnl)} · ${res.stats.cycles} 轮`;
    headPnl.classList.add(res.stats.realizedPnl >= 0 ? 'up' : 'down');
  }

  function renderHeadLive(o, chart) {
    headPnl.className = 'sp-head-pnl';
    headTitle.textContent = '策略';   // 列表里已有 #编号，标题栏不再重复
    if (!o) { headPnl.textContent = '—'; return; }
    const st = orderStats(o, priceFor(o, chart));
    headPnl.textContent = `${fmtMoney(st.realizedPnl)} · ${st.cycles} 轮`;
    headPnl.classList.add(st.realizedPnl >= 0 ? 'up' : 'down');
  }

  /**
   * 唯一一处决定「哪个板块在什么时候可见 + 各区块标题」。
   * 以前这套规则散在 syncMode / syncDetailVisibility / renderHistory / placeDetails 四处，
   * 加一个区块要改四个地方，还容易互相覆盖。
   */
  function applyLayout() {
    const bt = mode === 'backtest';
    const create = mode === 'create';
    const live = mode === 'live';
    const hasSel = live && orders.some((o) => o.id === selectedId);

    modeBtns.backtest.classList.toggle('active', bt);
    modeBtns.create.classList.toggle('active', create);
    modeBtns.live.classList.toggle('active', live);

    // 创建相关（策略类型 / 参数 / 占用资金 / 预览 / 创建按钮）只在「创建」
    selSect.style.display = live ? 'none' : '';
    paramSect.style.display = live ? 'none' : '';
    // AI 只在回测页出现；创建页改用一条紧凑入口（AI 策略不能建单），实盘页完全不需要
    aiSect.style.display = bt ? '' : 'none';
    aiBanner.style.display = create ? '' : 'none';
    // 创建页选中的是 AI 策略：说清为什么不能建单，并给一键切回测
    const aiSel = !!(STRATEGIES[strategyId] && STRATEGIES[strategyId].ai);
    aiNotice.style.display = (create && aiSel) ? '' : 'none';
    if (create && aiSel) {
      aiNotice.innerHTML = '';
      aiNotice.append(
        el('span', { class: 'sp-ai-notice-txt', text: '仅支持回测，不能建单' }),
        el('button', {
          class: 'sp-ai-notice-btn', type: 'button', text: '去回测',
          onclick: () => { mode = 'backtest'; syncMode(); persist(); apply(); },
        }),
      );
    }
    createBtn.disabled = create && aiSel;
    createBtn.textContent = (create && aiSel) ? 'AI 策略不能建单' : '+ 创建策略单';
    btSect.style.display = bt ? '' : 'none';
    liveSect.style.display = bt ? 'none' : '';
    fundRow.style.display = create ? '' : 'none';
    createRow.style.display = create ? '' : 'none';
    ordersBox.style.display = live ? '' : 'none';
    // 按钮态只反映 showAllLines 本身：创建页才看得见这个按钮，但实盘里也可能
    // 带着「预览全部」的状态（点卡片会清掉），不能按模式去抹平，否则点了没反应。
    previewBtn.classList.toggle('active', showAllLines);

    // 详情三块：创建页不显示；实盘「收起」时跟着挂单线一起收；历史成交还要求有选中单
    const hideDetail = create || (live && orderHidden);
    statSect.style.display = hideDetail ? 'none' : '';
    tradeSect.style.display = hideDetail ? 'none' : '';
    histSect.style.display = (live && !orderHidden && hasSel) ? '' : 'none';

    liveTitle.textContent = create ? '创建策略单' : '策略单列表';
    paramTitle.textContent = create ? '新单参数（已有单不受影响）' : '参数';
    statTitle.textContent = live ? '策略单概况' : '回测结果';
    ttLabel.textContent = live ? '本单成交' : '买卖点';
    noteText.textContent = create
      ? '按当前新单参数预演全部计划挂单并列出清单，确认后点「+ 创建策略单」用模拟资金立即按当前价成交首单；新建单自动出现在「实盘」列表。'
      : (live
        ? '实盘策略单用模拟资金运行：收盘价越过挂单价即按挂单价成交；加仓单 / 埋单横虚线常驻图上，右侧价格轴显示挂单价。点策略单可切换/收起它的全部线。仅供模拟，不构成交易建议。'
        : '触发看已收盘 K 线的收盘价、成交价取挂单价（限价单口径）；横虚线＝各层挂单（蓝）/ 持仓均价 / 止盈卖出价（橙）。仅供策略预览，不构成交易建议。');
  }

  function syncMode() { applyLayout(); }

  /* -------------------------------------------------------- 参数表单 */
  function renderDesc() { desc.textContent = STRATEGIES[strategyId].desc; }

  /* ------------------------------------------------------------ AI 策略 */
  const TYPE_LABEL = {
    trend: '趋势跟随', mean_reversion: '均值回归', breakout: '突破',
    grid: '网格 / 补仓', dca: '定投补仓', momentum: '动量', other: '自定义',
  };

  function rebuildStrategySelect(cur) {
    sel.innerHTML = '';
    for (const id of STRATEGY_ORDER) {
      const def = STRATEGIES[id];
      if (!def) continue;
      sel.appendChild(el('option', { value: id, text: `${def.ai ? 'AI · ' : ''}${def.name}` }));
    }
    sel.value = STRATEGIES[cur] ? cur : STRATEGY_ORDER[0];
  }

  function specCardData(spec, def) {
    const conf = spec.confidence != null ? ` · 置信 ${Math.round(spec.confidence * 100)}%` : '';
    return {
      specId: def.id,
      name: spec.name,
      typeLabel: `${TYPE_LABEL[spec.type] || '自定义'}${conf}`,
      reasoning: spec.reasoning || spec.summary || '',
      code: describeSpec(spec),
      params: (spec.params || []).map((p) => ({
        label: p.label, value: p.value, unit: p.unit, reason: p.reason,
      })),
      warnings: spec.warnings || [],
    };
  }

  function selectStrategy(id) {
    if (!STRATEGIES[id]) return;
    strategyId = id;
    params = normalizeStrategyParams(id, null);
    sel.value = id;
    renderDesc();
    renderParams();
    syncMode();
    apply();
  }

  function renderAiCard(data) {
    aiCard.innerHTML = '';
    if (!data) return;
    aiCard.appendChild(el('div', { class: 'sp-ai-head' }, [
      el('span', { class: 'sp-ai-name', text: data.name || 'AI 策略' }),
      el('span', { class: 'sp-ai-tag', text: data.typeLabel || 'AI' }),
    ]));
    if (data.reasoning) aiCard.appendChild(el('div', { class: 'sp-ai-reason', text: data.reasoning }));
    if (data.code) aiCard.appendChild(el('pre', { class: 'sp-ai-code', text: data.code }));
    if (data.params && data.params.length) {
      const box = el('div', { class: 'sp-ai-params' });
      for (const p of data.params) {
        box.appendChild(el('div', { class: 'sp-ai-p', title: p.reason || '' }, [
          el('span', { class: 'k', text: p.label }),
          el('span', { class: 'v', text: `${p.value}${p.unit || ''}` }),
          el('span', { class: 'r', text: p.reason || '' }),
        ]));
      }
      aiCard.appendChild(box);
    }
    for (const w of data.warnings || []) {
      aiCard.appendChild(el('div', { class: 'sp-ai-warn', text: `· ${w}` }));
    }
    const foot = el('div', { class: 'sp-ai-foot' });
    if (data.specId && STRATEGIES[data.specId] && data.specId !== strategyId) {
      foot.appendChild(el('button', {
        class: 'sp-ai-load', text: '载入这份策略',
        onclick: () => selectStrategy(data.specId),
      }));
    }
    if (data.specId && STRATEGIES[data.specId] && STRATEGIES[data.specId].ai) {
      const del = el('button', { class: 'sp-ai-del', text: '删除' });
      let armed = false;
      del.addEventListener('click', () => {
        if (!armed) {
          armed = true;
          del.textContent = '确认删除';
          del.classList.add('armed');
          setTimeout(() => { armed = false; del.textContent = '删除'; del.classList.remove('armed'); }, 4000);
          return;
        }
        removeSaved(data.specId);
        rebuildStrategySelect('martingale');
        selectStrategy('martingale');
        aiCard.innerHTML = '';
        saveLS(AI_LAST, null);
        toast('已删除该 AI 策略', 2200);
      });
      foot.appendChild(del);
    }
    if (foot.childNodes.length) aiCard.appendChild(foot);
  }

  async function runAi() {
    if (aiBusy) return;
    const text = aiInput.value.trim();
    if (text.length < 4) { toast('请先写一句策略描述', 2400); aiInput.focus(); return; }
    const chart = getChart();
    if (!chart || !Array.isArray(chart.bars) || chart.bars.length < 30) {
      toast('行情还没就绪（至少 30 根 K 线）', 2600);
      return;
    }
    aiBusy = true;
    aiRun.disabled = true;
    aiRun.textContent = '解析中…';
    aiState.className = 'sp-ai-state loading';
    aiState.textContent = '本机模型推理中，约 10~40 秒';
    try {
      const peers = typeof opts.getSymbols === 'function' ? opts.getSymbols() : [];
      const res = await generateStrategy(text, buildContext(chart, { peers: peers.slice(0, 12) }));
      if (!res.ok) {
        aiState.className = 'sp-ai-state bad';
        const first = (res.errors && res.errors[0]) || '未知错误';
        aiState.textContent = `失败：${String(first).slice(0, 90)}`;
        toast('AI 解析失败，面板里有具体原因', 3400);
        return;
      }
      const def = installSpec(res.spec);
      const data = specCardData(res.spec, def);
      saveLS(AI_LAST, Object.assign({ text }, data));
      rebuildStrategySelect(def.id);
      strategyId = def.id;
      params = normalizeStrategyParams(def.id, null);
      sel.value = def.id;
      // AI 策略是信号式回测：直接落到「回测」页，否则用户在创建页生成后什么都看不到
      mode = 'backtest';
      renderDesc();
      renderParams();
      syncMode();
      renderAiCard(data);
      aiState.className = 'sp-ai-state ok';
      aiState.textContent = '已生成 · 已填入当前策略';
      persist();
      apply();
      toast(`AI 策略「${def.name}」已载入，可微调参数后看回测`, 3600);
    } catch (err) {
      aiState.className = 'sp-ai-state bad';
      aiState.textContent = `失败：${String(err && err.message ? err.message : err).slice(0, 90)}`;
    } finally {
      aiBusy = false;
      aiRun.disabled = false;
      aiRun.textContent = 'AI 解析';
    }
  }

  aiRun.addEventListener('click', runAi);
  // 任何来源注册了 AI 策略（面板内的解析、测试钩子、以后的导入）都要刷新下拉框
  window.addEventListener('tl:ai-installed', () => rebuildStrategySelect(strategyId));
  aiCfgBtn.addEventListener('click', async () => {
    aiCfgOpen = !aiCfgOpen;
    aiCfgBox.style.display = aiCfgOpen ? '' : 'none';
    if (!aiCfgOpen) return;
    const cfg = loadCfg();
    aiBaseInp.value = cfg.base;
    aiModelInp.value = cfg.model;
    aiCfgInfo.className = 'sp-ai-cfg-info';
    aiCfgInfo.textContent = '检测中…';
    const p = await probe();
    aiCfgInfo.className = `sp-ai-cfg-info ${p.ok ? 'ok' : 'bad'}`;
    aiCfgInfo.textContent = p.ok
      ? `可用 · ${(p.models || []).length} 个模型`
      : `不可用：${String(p.detail || '').slice(0, 60)}`;
  });
  aiCfgSave.addEventListener('click', () => {
    const base = aiBaseInp.value.trim();
    const model = aiModelInp.value.trim();
    const chk = checkBase(base);
    if (!chk.ok) {
      aiCfgInfo.className = 'sp-ai-cfg-info bad';
      aiCfgInfo.textContent = chk.msg;
      return;
    }
    if (!model) {
      aiCfgInfo.className = 'sp-ai-cfg-info bad';
      aiCfgInfo.textContent = '模型名不能为空（填服务端 /models 返回的 id）';
      return;
    }
    saveCfg({ base, model });
    aiCfgBox.style.display = 'none';
    aiCfgOpen = false;
    const isDesktop = typeof window !== 'undefined' && window.native;
    toast(isDesktop ? '模型接口已保存' : '已保存；浏览器版需在服务端设置 TL_LLM_BASE 才生效', isDesktop ? 2000 : 4200);
  });

  function renderParams() {
    paramBox.innerHTML = '';
    for (const p of STRATEGIES[strategyId].params) {
      const inp = el('input', {
        type: 'number', value: String(params[p.key]),
        min: p.min, max: p.max, step: p.step, 'data-key': p.key,
      });
      inp.addEventListener('input', () => {
        const raw = inp.value.trim();
        if (!raw) return;
        const v = Number(raw);
        if (!Number.isFinite(v)) return;
        params[p.key] = clamp(v, p.min, p.max);
        clearTimeout(inputTimer);
        inputTimer = setTimeout(apply, 140);
      });
      inp.addEventListener('blur', () => {
        const raw = inp.value.trim();
        const v = Number(raw);
        params[p.key] = raw && Number.isFinite(v) ? clamp(v, p.min, p.max) : params[p.key];
        inp.value = String(params[p.key]);
      });
      paramBox.appendChild(el('div', { class: 'sp-param', title: p.hint || '' }, [
        el('div', { class: 'sp-p-label', text: p.label }),
        el('div', { class: 'sp-p-input' }, [inp, el('span', { class: 'sp-unit', text: p.unit || '' })]),
      ]));
    }
  }

  /* ------------------------------------------------------------ 统计 */
  function renderCards(cards) {
    statBox.innerHTML = '';
    for (const [k, v, sub, tone] of cards) {
      statBox.appendChild(el('div', { class: 'sp-stat' }, [
        el('div', { class: 'k', text: k }),
        el('div', { class: `v ${tone}`, text: v }),
        el('div', { class: 's', text: sub }),
      ]));
    }
  }

  function renderStats(res, emptyText) {
    if (!res || !res.stats.bars) {
      renderCards([]);
      statBox.appendChild(el('div', { class: 'sp-empty', text: emptyText || '等待行情加载…' }));
      return;
    }
    const s = res.stats;
    renderCards([
      ['完成轮数', String(s.cycles), `${s.wins} 胜 / ${s.losses} 负`, ''],
      ['胜率', `${s.winRate.toFixed(1)}%`, '按已平仓轮次', ''],
      ['已实现盈亏', fmtMoney(s.realizedPnl), '已扣双边手续费', s.realizedPnl >= 0 ? 'up' : 'down'],
      ['累计投入', fmtNum(s.invested), 'USDT', ''],
      ['收益率', signed(s.roi), '相对累计投入', s.roi >= 0 ? 'up' : 'down'],
      ['最大层数', String(s.maxLayers), `共 ${s.buyCount} 次买入`, ''],
      ['最大回撤', fmtMoney(-s.maxDrawdown), `${s.maxDrawdownPct.toFixed(2)}%`, 'down'],
      ['当前持仓', s.openLayers ? `${s.openLayers} 层` : '空仓',
        s.openLayers ? `浮盈亏 ${fmtMoney(s.openPnl)}` : '—', s.openLayers ? 'warn' : ''],
    ]);
  }

  function renderLiveStats(o, chart) {
    if (!o) {
      renderCards([]);
      statBox.appendChild(el('div', { class: 'sp-empty', text: '还没有策略单，点上方「创建策略单」' }));
      return;
    }
    const st = orderStats(o, priceFor(o, chart));
    const digits = chart ? chart.digits : 2;
    const add = o.orders.find((x) => x.kind === 'add');
    const tp = o.orders.find((x) => x.kind === 'tp');
    renderCards([
      ['已实现盈亏', fmtMoney(st.realizedPnl), `${st.cycles} 轮 · 胜率 ${st.winRate.toFixed(0)}%`, st.realizedPnl >= 0 ? 'up' : 'down'],
      ['未实现盈亏', fmtMoney(st.floating), `市值 − 已成交 ${st.openLayers} 层成本`, st.floating >= 0 ? 'up' : 'down'],
      ['持仓均价', st.avg == null ? '—' : fmtPrice(st.avg, digits), '不含手续费', ''],
      ['加仓挂单', add ? fmtPrice(add.price, digits) : '—', add ? `第 ${add.layer} 层 · ${fmtNum(add.amount)}` : '层数已用尽', ''],
      ['止盈埋单', tp ? fmtPrice(tp.price, digits) : '—', tp ? `保本价 +${o.params.takeProfitPct}%` : '当前空仓', ''],
      ['总收益率', signed(st.roi), '含浮动盈亏', st.roi >= 0 ? 'up' : 'down'],
    ]);
  }

  /* -------------------------------------------------- 挂单手工编辑 */
  function closeEditor() {
    editor.style.display = 'none';
    editor.innerHTML = '';
    if (editorCleanup) { editorCleanup(); editorCleanup = null; }
  }

  /* ------------------------------------------- 删除策略单：二次确认
   * 删除是不可逆的（持仓 / 挂单 / 成交记录 / 本轮手工修改一起没），
   * 原来点一下就删，误触代价太大。弹窗挂在 body，行情刷新重建列表不会打断它。
   */
  let confirmCleanup = null;
  function closeConfirm() {
    if (!confirmCleanup) return;
    const fn = confirmCleanup;
    confirmCleanup = null;
    fn();
  }
  function confirmDelete(o, onConfirm) {
    closeConfirm();
    const backdrop = el('div', { class: 'modal-backdrop show sp-confirm-backdrop' });
    const box = el('div', { class: 'modal sp-confirm' });
    const posText = o.position
      ? `${o.position.layers.length} 层持仓 · ${o.orders.filter((x) => x.kind === 'add').length} 张加仓挂单`
      : '当前空仓';
    const info = [
      o.name || `策略单 #${o.no}`,
      o.symbol || '—', o.interval || '—',
      o.status === 'running' ? '运行中' : '已停止',
      posText,
    ].join(' · ');
    const cancel = el('button', { class: 'sp-edit-btn', text: '取消' });
    const okBtn = el('button', { class: 'sp-edit-btn danger', text: '确认删除' });
    box.append(
      el('div', { class: 'sp-confirm-title', text: `删除策略单 #${o.no}？` }),
      el('div', {
        class: 'sp-confirm-desc',
        text: '删除后这张单的持仓、挂单、成交记录与本轮手工修改会一并移除，且无法恢复。',
      }),
      el('div', { class: 'sp-confirm-info', text: info }),
      el('div', { class: 'sp-confirm-acts' }, [cancel, okBtn]),
    );
    backdrop.appendChild(box);
    document.body.appendChild(backdrop);

    const onKey = (ev) => { if (ev.key === 'Escape') closeConfirm(); };
    backdrop.addEventListener('mousedown', (ev) => { if (ev.target === backdrop) closeConfirm(); });
    document.addEventListener('keydown', onKey, true);
    confirmCleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
    };
    cancel.addEventListener('click', closeConfirm);
    okBtn.addEventListener('click', () => { closeConfirm(); onConfirm(); });
    cancel.focus();
  }

  /**
   * 打开某一档挂单的编辑弹层。弹层挂在面板根节点、position:fixed，
   * 因此行情刷新重建列表时不会把输入框一起销毁。
   * 保存时：先做参数校验（引擎侧），再按需「标记已触发」，任一步失败整体回滚。
   */
  function openEditor(o, ord, anchor) {
    const chart = getChart();
    if (!o || !ord) return;
    if (!matched(o, chart)) {
      toast(`策略单 #${o.no} 属于 ${o.symbol} · ${o.interval}，请先切回该图表再改`, 3200);
      return;
    }
    closeEditor();          // 先关掉可能还开着的上一个编辑框（顺带解绑 document 监听）
    const isTp = ord.kind === 'tp';
    const digits = chart ? chart.digits : 2;
    const px = (v) => fmtPrice(v, digits);
    // 触发价按图表小数位显示（内部可能是长浮点，直接铺进输入框会溢出）
    const showPrice = (v) => String(Number(v.toFixed(Math.max(2, Math.min(8, digits)))));
    editor.innerHTML = '';

    const priceInp = el('input', {
      class: 'sp-edit-inp', type: 'number', step: 'any',
      value: showPrice(ord.price),
    });
    const amountInp = isTp ? null : el('input', {
      class: 'sp-edit-inp', type: 'number', step: 'any', min: 1,
      value: String(Number(ord.amount.toFixed(2))),
    });
    const qtyHint = el('span', { class: 'sp-edit-hint' });
    const filledCb = isTp ? null : el('input', { type: 'checkbox' });
    const errBox = el('div', { class: 'sp-edit-err' });

    const refreshQty = () => {
      if (!qtyHint || !amountInp) return;      // 止盈单没有金额输入
      const p = Number(priceInp.value);
      const a = Number(amountInp.value);
      qtyHint.textContent = Number.isFinite(p) && p > 0 && Number.isFinite(a) && a > 0
        ? `≈ ${fmtQty(a / p)} 个` : '';
    };
    priceInp.addEventListener('input', refreshQty);
    if (amountInp) amountInp.addEventListener('input', refreshQty);
    refreshQty();

    const rows = [
      el('div', { class: 'sp-edit-title', text: isTp ? `#${o.no} 止盈单` : `#${o.no} 加仓${ord.layer}` }),
      el('label', { class: 'sp-edit-row' }, [
        el('span', { text: '触发价' }), priceInp,
      ]),
    ];
    if (amountInp) {
      rows.push(el('label', { class: 'sp-edit-row' }, [el('span', { text: '挂单金额' }), amountInp]));
      rows.push(el('div', { class: 'sp-edit-sub' }, [qtyHint]));
      rows.push(el('label', { class: 'sp-edit-check' }, [
        filledCb, el('span', { text: '已触发（按该价立即成交，可撤销）' }),
      ]));
    } else {
      const be = breakEvenPriceOf(o);
      rows.push(el('div', { class: 'sp-edit-sub' , text: Number.isFinite(be)
        ? `含费保本价 ${px(be)}，低于它平仓会亏损` : '' }));
    }
    rows.push(errBox);
    rows.push(el('div', { class: 'sp-edit-acts' }, [
      el('button', {
        class: 'sp-edit-btn primary', text: '保存',
        onclick: () => save(),
      }),
      el('button', {
        class: 'sp-edit-btn',
        text: isTp ? '恢复策略价' : (ord.extraId ? '删除该加仓单' : '恢复默认价'),
        onclick: () => {
          const r = isTp ? resetTakeProfit(o) : resetAddOrder(o, ord.layer);
          if (!r.ok) { showErrors(r.errors); return; }
          persistOrders(); apply(); closeEditor();
        },
      }),
      el('button', { class: 'sp-edit-btn', text: '取消', onclick: closeEditor }),
    ]));
    for (const r of rows) editor.appendChild(r);

    const showErrors = (list) => {
      errBox.innerHTML = '';
      for (const msg of (list || ['未知错误'])) {
        errBox.appendChild(el('div', { text: `· ${msg}` }));
      }
    };

    function save() {
      const price = Number(priceInp.value);
      const amount = amountInp ? Number(amountInp.value) : undefined;
      // 组合操作要么全成、要么全回滚：先快照整张单
      const before = snapshotOrder(o);
      let res = isTp
        ? editTakeProfit(o, price)
        : editAddOrder(o, ord.layer, amount === undefined ? { price } : { price, amount });
      if (res.ok && filledCb && filledCb.checked) {
        res = markAddFilled(o, ord.layer);
      }
      if (!res.ok) {
        restoreOrderSnapshot(o, before);       // 比如改价成功但标记触发失败 → 一起退回
        showErrors(res.errors);
        return;
      }
      persistOrders();
      apply();
      closeEditor();
    }

    placeEditor(anchor);
    priceInp.focus();
    priceInp.select();
  }

  /** 「+ 添加加仓单」：默认接在最低一档下面 1%，金额沿用该档 */
  function openExtraEditor(o, anchor) {
    const chart = getChart();
    if (!o) return;
    if (!matched(o, chart)) {
      toast(`策略单 #${o.no} 属于 ${o.symbol} · ${o.interval}，请先切回该图表再改`, 3200);
      return;
    }
    closeEditor();
    const digits = chart ? chart.digits : 2;
    const adds = (o.orders || []).filter((x) => x.kind === 'add').sort((a, b) => b.price - a.price);
    const lowest = adds[adds.length - 1];
    const defPrice = lowest ? lowest.price * 0.99 : (Number.isFinite(o.lastPrice) ? o.lastPrice * 0.95 : 0);
    const defAmount = lowest ? lowest.amount : (o.params.addOrder || 1000);

    const priceInp = el('input', {
      class: 'sp-edit-inp', type: 'number', step: 'any',
      value: String(Number(defPrice.toFixed(Math.max(2, Math.min(8, digits))))),
    });
    const amountInp = el('input', {
      class: 'sp-edit-inp', type: 'number', step: 'any', min: 1,
      value: String(Number(Number(defAmount).toFixed(2))),
    });
    const qtyHint = el('span', { class: 'sp-edit-hint' });
    const errBox = el('div', { class: 'sp-edit-err' });

    const refreshQty = () => {
      const p = Number(priceInp.value);
      const a = Number(amountInp.value);
      qtyHint.textContent = p > 0 && a > 0 ? `≈ ${fmtQty(a / p)} 个` : '';
    };
    priceInp.addEventListener('input', refreshQty);
    amountInp.addEventListener('input', refreshQty);
    refreshQty();

    const showErrors = (list) => {
      errBox.innerHTML = '';
      for (const msg of (list || ['未知错误'])) errBox.appendChild(el('div', { text: `· ${msg}` }));
    };

    const save = () => {
      const before = snapshotOrder(o);
      const r = addExtraOrder(o, Number(priceInp.value), Number(amountInp.value));
      if (!r.ok) { restoreOrderSnapshot(o, before); showErrors(r.errors); return; }
      persistOrders(); apply(); closeEditor();
    };

    editor.append(
      el('div', { class: 'sp-edit-title', text: `#${o.no} 新增加仓单（本轮有效）` }),
      el('label', { class: 'sp-edit-row' }, [el('span', { text: '触发价' }), priceInp]),
      el('label', { class: 'sp-edit-row' }, [el('span', { text: '挂单金额' }), amountInp]),
      el('div', { class: 'sp-edit-sub' }, [qtyHint]),
      errBox,
      el('div', { class: 'sp-edit-acts' }, [
        el('button', { class: 'sp-edit-btn primary', text: '添加', onclick: save }),
        el('button', { class: 'sp-edit-btn', text: '取消', onclick: closeEditor }),
      ]),
    );
    placeEditor(anchor);
    priceInp.focus();
    priceInp.select();
  }

  /** 弹层定位 + 外部点击/Esc 关闭 */
  function placeEditor(anchor) {
    editor.style.display = 'block';
    const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
    const w = editor.offsetWidth || 232;
    const h = editor.offsetHeight || 190;
    const left = r ? Math.min(window.innerWidth - w - 12, Math.max(12, r.right - w)) : 12;
    const top = r ? Math.min(window.innerHeight - h - 12, r.bottom + 6) : 80;
    editor.style.left = `${left}px`;
    editor.style.top = `${Math.max(12, top)}px`;
    const onDown = (e) => { if (!editor.contains(e.target)) closeEditor(); };
    const onKey = (e) => { if (e.key === 'Escape') closeEditor(); };
    setTimeout(() => {
      document.addEventListener('mousedown', onDown, true);
      document.addEventListener('keydown', onKey, true);
    }, 0);
    editorCleanup = () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }

  /** 含费保本价（弹层提示用）；没有持仓时返回 NaN */
  function breakEvenPriceOf(o) {
    const p = o && o.position;
    if (!p || !(p.qty > 0)) return NaN;
    const fee = (o.params.feePct || 0) / 100;
    return (p.cost + p.fees) / (p.qty * (1 - fee));
  }

  /* -------------------------------------------------------- 成交列表 */
  function renderTrades(res, chart, emptyText, summary, pending, order) {
    // 标题右侧：当前持仓的总买入量 / 平均成本 / 总买入金额
    ttSum.innerHTML = '';
    if (summary) {
      const digits = chart ? chart.digits : 2;
      for (const [full, short, val] of [
        ['总买入量', '量', fmtQty(summary.qty || 0)],
        ['平均成本', '均', summary.avg == null ? '—' : fmtPrice(summary.avg, digits)],
        ['总买入金额', '额', fmtNum(summary.cost || 0)],
      ]) {
        ttSum.appendChild(el('span', { class: 'sp-tt-item', title: full, text: `${short} ${val}` }));
      }
    }
    const orders = Array.isArray(pending) ? pending : [];
    // 「本单成交」只看**当前这一轮**：上一轮（含手工改过/加过的档）的成交已经归档到
    // 「历史成交」里，再平铺在这里会让用户以为它们还能撤销/还属于本轮。
    // 回测模式（没有 order）仍然列出全部买卖点。
    const live = !!order;
    const curCycle = live && order.position ? order.position.cycle : null;
    const allMarks = res ? res.marks : [];
    // 分批止盈（partial sell）只在「历史成交」里单列一轮，不塞进本单成交的买卖点列表。
    // 卖掉某一层后它会**释放槽位、重新挂成未成交单**：此时该层的买入成交行也要隐藏，
    // 否则同一档会出现「✓ 加仓N ·已卖」+「撤销」，状态自相矛盾（用户明确否过）。
    // 反复「卖出→重挂→再成交」时只留每层最近一条买入行，避免重复。
    let marks = allMarks;
    if (live) {
      const held = new Set(((order.position && order.position.layers) || []).map((x) => x.layer));
      const lastBuy = new Map();
      allMarks.forEach((m, idx) => {
        if (curCycle == null || m.cycle !== curCycle || m.partial) return;
        if (m.type === 'buy' && Number(m.layer) > 1) lastBuy.set(m.layer, idx);
      });
      marks = allMarks.filter((m, idx) => {
        if (curCycle == null || m.cycle !== curCycle || m.partial) return false;
        if (m.type === 'buy' && Number(m.layer) > 1) {
          return lastBuy.get(m.layer) === idx && held.has(m.layer);
        }
        return true;
      });
    }
    keepScroll([tradeBox, body], () => {
      tradeBox.innerHTML = '';
      buildTrades(marks, orders, chart, emptyText, summary, order);
    });
  }

  /** 真正的行渲染（被 keepScroll 包住，保证不跳顶） */
  function buildTrades(marks, orders, chart, emptyText, summary, order) {
    if (!marks.length && !orders.length) {
      tradeBox.appendChild(el('div', { class: 'sp-empty', text: emptyText || '当前参数下没有产生信号' }));
      return;
    }
    const digits = chart ? chart.digits : 2;

    /** 未成交挂单一行 */
    const pendingRow = (od) => {
      const isTp = od.kind === 'tp';
      const qty = isTp ? od.qty : (Number.isFinite(od.price) && od.price > 0 ? od.amount / od.price : NaN);
      return el('div', {
        class: 'sp-trade pending',
        title: `未成交挂单 · ${isTp ? '止盈埋单' : `加仓第 ${od.layer} 层`} · 价位横虚线已画在图上`,
      }, [
        el('span', { class: `side ${isTp ? 'sell' : 'buy'}`, text: isTp ? '○ 止盈' : `○ 加仓${od.layer}` }),
        el('span', { class: 'px', text: fmtPrice(od.price, digits) }),
        el('div', { class: 'sp-trade-acts' }, [
          el('button', {
            class: 'sp-trade-edit', text: '改',
            title: '修改这档挂单的触发价 / 金额 / 是否已触发',
            onclick: (e) => {
              e.stopPropagation();
              if (!order) return;
              const ord2 = (order.orders || []).find((x) => x.kind === od.kind
                && (od.kind === 'tp' || x.layer === od.layer));
              if (!ord2) { toast('这档挂单已经变化，请刷新后再试', 2600); return; }
              openEditor(order, ord2, e.currentTarget);
            },
          }),
          // 止盈埋单不能删（删了就无法平仓）；只有加仓挂单可以撤单
          ...(isTp ? [] : [el('button', {
            class: 'sp-trade-del', text: '删',
            title: '删除这档加仓挂单：本轮不再挂出，已成交的不能删',
            onclick: (e) => {
              e.stopPropagation();
              if (!order) return;
              const ord2 = (order.orders || []).find((x) => x.kind === 'add' && x.layer === od.layer);
              if (!ord2) { toast('这档挂单已经变化，请刷新后再试', 2600); return; }
              const r = deleteAddOrder(order, ord2.layer);
              if (!r.ok) { toast(r.errors[0] || '删除失败', 3000); return; }
              persistOrders(); apply();
            },
          })]),
        ]),
        el('span', {
          class: 'qty',
          text: `量 ${fmtQty(qty)} · ${isTp ? '全部平仓' : `额 ${fmtNum(od.amount)}`}`,
          title: `预计${isTp ? '卖出' : '买入'}量 ${fmtQty(qty)}${isTp ? '' : ` · 挂单金额 ${fmtNum(od.amount)} USDT`}`,
        }),
        el('span', { class: 'meta', text: `#${od.orderNo} · 待触发` }),
      ]);
    };

    /** 已成交一行 */
    const fillRow = (m) => {
      const isBuy = m.type === 'buy';
      // 已成交的层沿用「第几层」的说法，才看得出它和挂单是同一张阶梯。
      // 卖掉的一档会回到「未成交挂单」状态，它的买入行在这里根本不会渲染。
      const sideText = isBuy
        ? (m.layer === 1 ? '✓ 首单' : `✓ 加仓${m.layer}`)
        : (m.partial ? `✓ 卖出加仓${m.layer}` : '✓ 止盈');
      const side = el('span', { class: `side ${isBuy ? 'buy' : 'sell'}`, text: sideText });
      const px = el('span', { class: 'px', text: fmtPrice(m.price, digits) });
      const qtyText = fmtQty(m.qty);
      const amtText = fmtNum(m.amount);
      const detail = el('span', {
        class: 'qty',
        text: `量 ${qtyText} · 额 ${amtText}`,
        title: `${isBuy ? '买入' : '卖出'}量 ${qtyText} · ${isBuy ? '买入金额' : '卖出金额'} ${amtText} USDT`,
      });
      const meta = el('span', { class: 'meta', text: `#${m.cycle} · ${fmtDate(m.t)}` });
      const pnl = (isBuy && m.manualFill)
        ? el('button', {
          class: 'sp-trade-undo', text: '撤销',
          title: '撤销这笔手工「标记已触发」：持仓、资金、止盈价一起还原',
          onclick: (e) => {
            e.stopPropagation();
            if (!order) return;
            const r = unfillManualAdd(order, m.layer);
            if (!r.ok) { toast(r.errors[0] || '撤销失败', 3200); return; }
            persistOrders(); apply();
          },
        })
        : el('span', { class: 'pnl', text: isBuy ? '' : fmtMoney(m.pnl) });
      if (!isBuy && Number.isFinite(m.pnl)) pnl.style.color = m.pnl >= 0 ? 'var(--up)' : 'var(--down)';
      // 「卖出已盈利的加仓单」：手工标记触发的和**策略自动成交的**一视同仁。
      // 判定必须用图表实时价 —— 自动成交发生在下跌那根 K 线，order.lastPrice 会停在
      // 那个低点，反弹后界面价已涨却仍判未盈利，自动成交的档就永远看不到卖出按钮。
      // 跨标的单 priceFor 返回 null，退回该单自己的 lastPrice（别拿 BTC 价算 SOL 单）。
      const pxSafe = (v) => (Number.isFinite(v) ? fmtPrice(v, digits) : '—');
      const livePx = order ? priceFor(order, chart) : null;
      const sellPx = Number.isFinite(livePx) && livePx > 0
        ? livePx : (order ? order.lastPrice : NaN);
      const quote = (order && isBuy && Number(m.layer) > 1)
        ? layerSellQuote(order, m.layer, { price: sellPx }) : null;
      // 未盈利 / 已卖出 / 没有实时价时**不出现按钮**（用户明确要求：有盈利才显示）。
      const sellBtn = (quote && quote.sellable)
        ? el('button', {
          class: 'sp-trade-sell', text: '卖出',
          title: `按现价 ${pxSafe(quote.price)} 卖出「加仓${m.layer}」，预计落袋 ${fmtMoney(quote.estPnl)}（含费保本价 ${pxSafe(quote.breakEven)}）；卖出后本轮继续运行`,
          onclick: (e) => {
            e.stopPropagation();
            if (!order) return;
            const r = sellProfitableLayer(order, m.layer, { price: sellPx });
            if (!r.ok) { toast(r.errors[0] || '卖出失败', 3200); return; }
            persistOrders(); apply();
          },
        })
        : null;
      const third = sellBtn ? el('div', { class: 'sp-trade-acts' }, [pnl, sellBtn]) : pnl;
      const row = el('div', { class: 'sp-trade filled', title: `第 ${m.i + 1} 根 K 线 · 点击定位` },
        [side, px, third, detail, meta]);
      row.addEventListener('click', () => focusAt(getChart(), m.i));
      return row;
    };

    /** 被删掉的槽位：留在原位显示，给一个「恢复」入口（位置不变、误删可撤回） */
    const deletedRow = (layer) => el('div', {
      class: 'sp-trade deleted',
      title: '这档加仓挂单已删除，本轮不再挂出；下一轮按参数自动恢复',
    }, [
      el('span', { class: 'side', text: `× 加仓${layer}` }),
      el('span', { class: 'px', text: '已删除' }),
      el('button', {
        class: 'sp-trade-undo', text: '恢复',
        title: '恢复这一档加仓挂单（按参数阶梯价）',
        onclick: (e) => {
          e.stopPropagation();
          if (!order) return;
          const r = restoreAddOrder(order, layer);
          if (!r.ok) { toast(r.errors[0] || '恢复失败', 3000); return; }
          persistOrders(); apply();
        },
      }),
      el('span', { class: 'qty', text: '本轮不再挂出' }),
      el('span', { class: 'meta', text: `#${order ? order.no : '—'}` }),
    ]);

    // 固定槽位：按「层号」排，不按价格排。
    // 用户手工改过价后，价位顺序可能和层号顺序不一致；如果按价格排，某张单一成交
    // 就会被挪到别的位置（看起来像序号乱跳）。这里让「加仓N」永远待在第 N 个槽位，
    // 成交后只是把这一行加粗（.sp-trade.filled），位置一点不动。止盈不属于买入阶梯，置顶。
    const items = [];
    for (const od of orders) {
      const isTp = od.kind === 'tp';
      items.push({ rank: isTp ? 0 : 1, layer: isTp ? 0 : od.layer, node: () => pendingRow(od) });
    }
    for (const m of marks.slice(-40)) {
      const isSell = m.type === 'sell';
      items.push({ rank: isSell ? 0 : 1, layer: isSell ? 0 : (m.layer || 0), node: () => fillRow(m) });
    }
    // 删掉的档号仍占着原来的槽位（不重排、不补挂），所以在列表里留一行占位
    if (order && Array.isArray(order.removedLayers)) {
      const used = new Set([...orders.map((x) => x.layer), ...marks.map((m) => m.layer)]);
      for (const l of order.removedLayers) {
        if (!Number.isFinite(l) || used.has(l)) continue;
        items.push({ rank: 1, layer: l, node: () => deletedRow(l) });
      }
    }
    items.sort((a, b) => (a.rank - b.rank) || (a.layer - b.layer));
    for (const it of items) tradeBox.appendChild(it.node());

    // 本轮还能再加一档（只在本轮有效，止盈/新一轮自动清空）
    if (order && order.position && order.status === 'running') {
      tradeBox.appendChild(el('button', {
        class: 'sp-trade-addrow', text: '+ 添加加仓单',
        title: '在当前最低一档下面再挂一档，只在本轮有效',
        onclick: (e) => { e.stopPropagation(); openExtraEditor(order, e.currentTarget); },
      }));
    }
  }

  /** 历史成交：按轮次列出该单的建仓/平仓情况（含当前未平仓轮） */
  function renderHistory(o, chart) {
    // 显隐统一由 applyLayout() 决定，这里只管内容
    if (mode !== 'live' || !o || orderHidden) { histBox.innerHTML = ''; return; }
    keepScroll([histBox, body], () => buildHistory(o, chart, histBox));
  }

  function buildHistory(o, chart) {
    histBox.innerHTML = '';
    const digits = chart ? chart.digits : 2;
    const rows = orderCycles(o);
    const trimmed = Number(o.trimmedRounds) || 0;
    histTitle.textContent = rows.length
      ? `历史成交 · ${rows.length} 轮${trimmed ? `（更早 ${trimmed} 轮已折叠）` : ''}`
      : '历史成交';
    if (!rows.length) {
      histBox.appendChild(el('div', { class: 'sp-empty', text: '还没有成交轮次' }));
      return;
    }
    for (const r of rows) {
      const tone = r.closed ? (r.pnl >= 0 ? 'up' : 'down') : 'open';
      histBox.appendChild(el('div', { class: `sp-hist${r.closed ? '' : ' open'}` }, [
        el('div', { class: 'sp-hist-row' }, [
          el('b', { class: 'sp-hist-no', text: `#${r.cycle}` }),
          el('span', { class: 'sp-hist-layers', text: r.partial ? r.label : `${r.layers} 层` }),
          el('span', { class: `sp-hist-pnl ${tone}`, text: r.closed ? fmtMoney(r.pnl) : '持仓中' }),
          el('span', { class: 'sp-hist-time', text: fmtDate(r.startT) }),
        ]),
        el('div', {
          class: 'sp-hist-sub',
          text: r.partial
            ? `加仓${r.layer} 买均价 ${fmtPrice(r.avg, digits)} → 卖出 ${fmtPrice(r.exitPrice, digits)} · 本轮继续`
            : (r.closed
              ? `均价 ${fmtPrice(r.avg, digits)} → 平仓 ${fmtPrice(r.exitPrice, digits)}`
              : `持仓均价 ${fmtPrice(r.avg, digits)} · 未平仓${r.partialSells ? ` · 已分批止盈 ${r.partialSells} 档` : ''}`),
        }),
      ]));
    }
  }

  /**
   * 滚动位置快照：必须在**任何 DOM 重建之前**取 —— 一旦节点被 innerHTML 摘掉，
   * 它的 scrollTop 立刻读成 0，事后再取就晚了。apply() 入口统一抓、出口统一还原。
   */
  function captureScroll() {
    const out = [];
    for (const n of [tradeBox, histBox, ordersBox, previewBox, body]) {
      if (n && n.isConnected) out.push({ n, top: n.scrollTop });
    }
    return out;
  }
  function restoreScroll(saved) {
    for (const { n, top } of saved) {
      if (!top) continue;
      if (!n.isConnected) continue;
      n.scrollTop = Math.min(top, Math.max(0, n.scrollHeight - n.clientHeight));
    }
  }

  /**
   * 重建列表时保住滚动位置（局部兜底，真正生效的是 apply() 的入口快照）。
   */
  function keepScroll(nodes, build) {
    const saved = nodes.filter(Boolean).map((n) => ({ n, top: n.scrollTop }));
    build();
    for (const { n, top } of saved) if (top) n.scrollTop = top;
  }

  /* ------------------------------------------------------ 策略单列表 */
  function matched(o, chart) {
    return !!chart && o.symbol === chart.symbol && o.interval === chart.interval;
  }

  /** 每张单只用「自己的」价格算盈亏：属于当前图表用实时价，否则回退到该单最后成交/推进价。
   *  以前一律传当前图表价，跨标的的单（例如 SOLUSDT 单 + BTC 图表）会被乘成天文数字。 */
  const priceFor = (o, chart) => (matched(o, chart) ? lastPriceOf(chart) : null);

  function renderOrders(chart) {
    // 用户正在卡片里改名称时绝不重建列表：innerHTML 一清空，输入框连同焦点一起没了，
    // 行情每根新 K 线都会调一次 apply()，等于打字打到一半被打断。
    const ae = typeof document !== 'undefined' ? document.activeElement : null;
    if (ae && ae.tagName === 'INPUT' && ordersBox.contains(ae)) { ordersDirty = true; return; }
    ordersDirty = false;
    if (!orders.length) {
      keepScroll([ordersBox, body], () => {
        ordersBox.innerHTML = '';
        ordersBox.appendChild(el('div', { class: 'sp-empty', text: '暂无策略单' }));
      });
      return;
    }
    // 顺序固定按编号（= 创建顺序）：点选 / 切图表 / 展开详情都不会让卡片跳位
    const sorted = orders.slice().sort((a, b) => (Number(a.no) || 0) - (Number(b.no) || 0));
    keepScroll([ordersBox, body], () => {
    ordersBox.innerHTML = '';
    for (const o of sorted) {
      const st = orderStats(o, priceFor(o, chart));
      const isSel = o.id === selectedId;
      const isMatched = matched(o, chart);
      const card = el('div', {
        class: `sp-order ${isSel ? 'active' : ''} ${isMatched ? '' : 'off'}`,
        title: '点击只看该策略单的买卖点与挂单',
      });
      card.style.setProperty('--oc-color', o.color || ORDER_PALETTE[0]);
      card.appendChild(el('i', { class: 'sp-oc-bar' }));

      const nameInp = el('input', { class: 'sp-oc-name', value: o.name || `#${o.no}` });
      nameInp.addEventListener('click', (e) => e.stopPropagation());
      nameInp.addEventListener('input', () => { o.name = nameInp.value; persistOrders(); });
      nameInp.addEventListener('keydown', (e) => e.stopPropagation());
      const status = el('span', {
        class: `sp-oc-status ${o.status === 'running' ? 'on' : ''}`,
        text: o.status === 'running' ? '运行中' : '已停止',
      });
      card.appendChild(el('div', { class: 'sp-oc-head' }, [
        el('span', { class: 'sp-oc-no', text: `#${o.no}` }), nameInp, status,
      ]));

      const p = o.params || {};
      card.appendChild(el('div', {
        class: 'sp-oc-sub',
        text: `跌${p.dropPct}% ×${p.multiplier} · 止盈${p.takeProfitPct}% · ${p.maxLayers}层 · ${fmtNum(o.budget)} · ${fmtTime(o.createdAt)}`,
      }));
      card.appendChild(el('div', {
        class: 'sp-oc-sub sp-oc-sym',
        text: `${o.symbol} · ${o.interval}${isMatched ? '' : '（点此切换回该图表）'}`,
      }));
      const pnlEl = el('b', { class: st.realizedPnl >= 0 ? 'up' : 'down', text: fmtMoney(st.realizedPnl) });
      card.appendChild(el('div', { class: 'sp-oc-row' }, [el('span', { text: '已实现' }), pnlEl]));
      const floatEl = el('b', { class: st.floating >= 0 ? 'up' : 'down', text: fmtMoney(st.floating) });
      card.appendChild(el('div', { class: 'sp-oc-row' }, [el('span', { text: '未实现' }), floatEl]));
      card.appendChild(el('div', { class: 'sp-oc-row' }, [
        el('span', { text: '持仓 / 挂单' }),
        el('b', { text: `${st.openLayers} 层 · ${o.orders.length} 单` }),
      ]));
      const add = o.orders.find((x) => x.kind === 'add');
      const tp = o.orders.find((x) => x.kind === 'tp');
      if (isSel && orderHidden) {
        card.appendChild(el('div', { class: 'sp-oc-hint', text: '图上标注已收起 · 再点该单显示' }));
      }
      card.appendChild(el('div', {
        class: 'sp-oc-prices',
        text: `加仓 ${add ? fmtPrice(add.price, chart ? chart.digits : 2) : '—'}　止盈 ${tp ? fmtPrice(tp.price, chart ? chart.digits : 2) : '—'}`,
      }));

      const stopBtn = el('button', { class: 'sp-oc-btn', text: o.status === 'running' ? '停止' : '已停止' });
      stopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (o.status === 'running') { stopOrder(o); persistOrders(); apply(); }
      });
      const delBtn = el('button', { class: 'sp-oc-btn del', text: '删除' });
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        confirmDelete(o, () => {
          orders = orders.filter((x) => x.id !== o.id);
          if (selectedId === o.id) selectedId = null;
          nextNo = renumberOrders(orders);   // 删掉的单立刻不占号
          persistOrders();
          persist();
          apply();
        });
      });
      card.appendChild(el('div', { class: 'sp-oc-acts' }, [stopBtn, delBtn]));

      card.addEventListener('click', () => {
        // 点同一张（且属于当前图表）的单 = 显示 / 收起它的全部挂单线与买卖点
        if (selectedId === o.id && isMatched) orderHidden = !orderHidden;
        else { selectedId = o.id; orderHidden = false; }
        showAllLines = false;                 // 聚焦这一张，退出「预览全部」
        previewBtn.classList.remove('active');
        persist();
        if (!isMatched) {
          // 跨标的 / 跨周期：直接把当前图表切回这张单所属的图表
          if (typeof opts.openSymbolInterval === 'function') {
            opts.openSymbolInterval(o.symbol, o.interval);
          } else {
            toast(`策略单 #${o.no} 属于 ${o.symbol} · ${o.interval}，请切换标的后查看`, 3200);
          }
        }
        apply();
      });
      ordersBox.appendChild(card);
    }
    });
    placeDetails();
  }

  /**
   * 详情区落位：实盘且选中某张单（未收起）时，把「策略单概况 / 本单成交 / 历史成交」
   * 整体搬进那张卡片内部展开（卡片顺序不变）；其余情况搬回列表下方的占位容器。
   * 三块是同一批 DOM 节点，搬来搬去不重建，内容也随之保留。
   */
  function placeDetails() {
    const card = mode === 'live' && !orderHidden
      ? ordersBox.querySelector('.sp-order.active') : null;
    const move = (target) => {
      // 节点已经在目标里就别再 append：重新插入会把内部列表的 scrollTop 归 0
      if (statSect.parentElement === target) return;
      keepScroll([tradeBox, histBox, body], () => target.append(statSect, tradeSect, histSect));
    };
    if (card) {
      let box = card.querySelector('.sp-order-detail');
      if (!box) {
        box = el('div', { class: 'sp-order-detail' });
        // 详情里的点击（定位 K 线、改名称等）不能冒泡到卡片，否则会被当成「收起」
        box.addEventListener('click', (e) => e.stopPropagation());
        card.appendChild(box);
      }
      move(box);
      return;
    }
    move(detailSlot);
  }

  /* ------------------------------------------------------ 策略单调度 */
  function advanceMatching(chart) {
    // 非写者不推进：两侧同时对接同一根 K 线会把同一档成交记两遍
    if (!ownerNow) return;
    let changed = false;
    for (const o of orders) {
      if (o.status !== 'running' || !matched(o, chart)) continue;
      if (advanceOrder(o, chart.bars).changed) changed = true;
    }
    if (changed) persistOrders();
  }

  function ensureSelection() {
    let o = orders.find((x) => x.id === selectedId);
    if (!o) {
      o = orders[0] || null;
      selectedId = o ? o.id : null;
    }
    return o;
  }

  function collectAllLines(chart) {
    const out = [];
    for (const o of orders) {
      if (o.status === 'running' && matched(o, chart)) out.push(...orderLines(o));
    }
    return out;
  }

  /** 计划档位（纯函数在 strategyPreview.js，便于单测） */
  const plannedOf = (chart) => planLines(params, lastPriceOf(chart));

  /**
   * 图上要画的预览线：已创建单的挂单（带 #单号/专属色）+ 当前参数的计划档位。
   * 首单是市价单、创建即成交，不进图上（曾被画成一条加仓线，与真实创建结果差一条）。
   */
  function previewLines(chart) {
    const planned = plannedOf(chart);
    return collectAllLines(chart)
      .concat(chartPreviewLines(planned, MAX_VISIBLE_LEVELS));
  }

  function renderPreviewList(chart) {
    if (mode !== 'create' || !showAllLines) {
      previewBox.innerHTML = '';
      previewBox.style.display = 'none';
      return;
    }
    previewBox.style.display = '';
    keepScroll([previewBox, body], () => buildPreviewList(chart));
  }

  function buildPreviewList(chart) {
    previewBox.innerHTML = '';
    const aiDef = STRATEGIES[strategyId];
    if (aiDef && aiDef.ai) {
      // AI 策略是信号式进出场，没有「第 N 档加仓价」这种东西，别硬套挂单预览
      previewBox.appendChild(el('div', { class: 'sp-sect-title', text: '挂单预览' }));
      previewBox.appendChild(el('div', {
        class: 'sp-pv-note',
        text: 'AI 策略按信号进出场，没有分批挂单价；入场 / 止损 / 止盈 / 支撑阻力已直接标在 K 线上，切到「回测」查看统计。',
      }));
      return;
    }
    const px = lastPriceOf(chart);
    const digits = chart ? chart.digits : 2;
    previewBox.appendChild(el('div', {
      class: 'sp-sect-title', text: `挂单预览 · 现价 ${fmtPrice(px, digits)}`,
    }));
    previewBox.appendChild(el('div', {
      class: 'sp-pv-note', text: '按当前「新单参数」预演，未创建策略单、不动用模拟资金；每条横线与右侧价签已同步画在图上。',
    }));
    const planned = plannedOf(chart);
    const addCount = planned.filter((l) => l.kind === 'add').length;
    if (addCount > MAX_VISIBLE_LEVELS) {
      previewBox.appendChild(el('div', {
        class: 'sp-pv-note',
        text: `共 ${addCount} 档加仓，图上仅显示前 ${MAX_VISIBLE_LEVELS} 档；策略仍按 ${Math.round(params.maxLayers)} 层运行。`,
      }));
    }
    for (const l of planned) {
      const isBase = l.kind === 'base';
      previewBox.appendChild(el('div', { class: `sp-pv-row ${l.kind}` }, [
        el('span', { class: 'sp-pv-kind', text: l.label }),
        el('span', { class: 'sp-pv-price', text: fmtPrice(l.price, digits) }),
        el('span', { class: 'sp-pv-amt', text: l.amount ? fmtNum(l.amount) : '全部平仓' }),
        el('span', {
          class: `sp-pv-state${isBase ? ' now' : ''}`,
          text: isBase ? '立即成交' : '待触发',
          title: isBase ? '首单是市价单：点「创建策略单」时按当时的现价成交，不会挂在图上' : '',
        }),
      ]));
    }
  }

  function createNewOrder() {
    const def = STRATEGIES[strategyId];
    // AI 策略只跑回测：它的规则是「信号式」的，与模拟盘的分批挂单撮合不是一套状态机。
    // 硬塞进去会得到一套看起来在跑、实际口径不对的单子，宁可不给。
    if (def && def.ai) {
      toast('AI 策略目前用于回测与图上标注，实盘撮合尚未接入', 3600);
      return;
    }
    const chart = getChart();
    if (!chart || !chart.bars.length) { toast('行情还没就绪，稍后再创建策略单', 2600); return; }
    nextNo = renumberOrders(orders);
    const no = nextNo;
    nextNo += 1;
    const o = createOrder({
      no,
      name: `${STRATEGIES[strategyId].name} #${no}`,
      color: ORDER_PALETTE[(no - 1) % ORDER_PALETTE.length],
      symbol: chart.symbol,
      interval: chart.interval,
      params,
      budget: capitalOf(params),
      bars: chart.bars,
      price: lastPriceOf(chart),      // 首单按当前价（实时价优先）立即成交
      now: Date.now(),
    });
    if (!o) { toast('这根 K 线的价格数据不可用，稍后再创建策略单', 2800); return; }
    orders.push(o);
    selectedId = o.id;
    orderHidden = false;
    mode = 'live';
    syncMode();
    persistOrders();
    persist();
    apply();
    toast(`已创建策略单 #${no}（占用资金 ${fundValue.textContent} USDT）`, 2600);
  }

  /* ------------------------------------------------------------ 调度 */
  function applyCore() {
    const chart = getChart();
    const all = getAllCharts();
    syncSymbol(chart);
    const aiDef = STRATEGIES[strategyId];
    if (aiDef && aiDef.ai) {
      fundValue.textContent = '不适用';   // 信号式策略没有「跑满所有层」的占用资金概念
      fundUnit.textContent = '';
    } else {
      fundUnit.textContent = 'USDT';
      const capital = requiredCapital(params);
      fundValue.textContent = Number.isFinite(capital) ? fmtNum(capital) : '∞';
    }
    // 策略单是「活」的：推进必须与面板显隐无关。以前放在下面的分支里，
    // 一收起右侧面板（early return）就不再吃新 K 线，再展开才一次性补算，
    // 成交时点与价格全错。这里先按最新行情推进，再决定画不画。
    const tradable = !!chart && Array.isArray(chart.bars) && chart.bars.length >= 2 && !chart.valueUnit;
    if (tradable) advanceMatching(chart);

    // 面板收起时清掉所有图上的信号与挂单线
    if (!opened) {
      for (const c of all) {
        if (c.strategy || c.strategyOrders.length) c.setStrategyView(null, []);
        if (c.aiLevels && c.aiLevels.length) c.setAiLevels([]);
      }
      result = null;
      renderHeadBacktest(null);
      return;
    }
    for (const c of all) {
      if (c === chart) continue;
      if (c.strategy || c.strategyOrders.length) c.setStrategyView(null, []);
      if (c.aiLevels && c.aiLevels.length) c.setAiLevels([]);
    }
    const macro = Boolean(chart && chart.valueUnit);
    if (!chart || !chart.bars || chart.bars.length < 2 || macro) {
      if (chart) {
        chart.setStrategyView(null, []);
        chart.setAiLevels([]);
      }
      result = null;
      renderHeadBacktest(null);
      renderStats(null, macro ? '当前是宏观数据标的，不适用交易策略' : null);
      renderTrades(null, chart, macro ? '—' : null);
      renderOrders(chart);
      renderHistory(null, chart);
      placeDetails();
      applyLayout();
      return;
    }
    chart.strategyVisible = showMarks;

    if (mode === 'live' || mode === 'create') {
      // 实盘/创建都不跑回测：图上的买卖点永远是选中那张单的成交记录（推进已在上面做过）
      const o = ensureSelection();
      const active = o && matched(o, chart) ? o : null;
      // 预览 = 已创建单的挂单 + 按当前参数预演的全部档位；否则只画选中单
      let lines = [];
      if (!orderHidden) {
        if (showAllLines) lines = mode === 'create' ? previewLines(chart) : collectAllLines(chart);
        else if (active) lines = orderLines(active).map((l) => Object.assign({}, l, { color: null }));
      }
      const view = (active && !orderHidden)
        ? orderView(active) : { id: 'live', mode: 'live', marks: [] };
      chart.setStrategyView(view, lines);
      // 实盘/创建只画挂单线；AI 关键点位属于「回测分析结论」，这里不叠
      chart.setAiLevels([]);
      renderHeadLive(o, chart);
      renderLiveStats(o, chart);
      const holding = active && active.position ? active.position : null;
      const summary = active ? {
        qty: holding ? holding.qty : 0,
        avg: holding ? holding.avg : null,
        cost: holding ? holding.cost : 0,
      } : null;
      const pending = active
        ? active.orders.map((x) => Object.assign({}, x, { orderNo: active.no })) : [];
      const flatHint = active && !active.position
        ? '本轮已平仓，等待冷却后开新一轮（历史记录见下方「历史成交」）' : null;
      renderTrades(active ? { marks: active.fills } : null, chart,
        active ? flatHint : '请先创建策略单，或切换到该单所属标的', summary, pending, active);
      renderOrders(chart);
      renderPreviewList(chart);
      renderHistory(active, chart);
      applyLayout();
      placeDetails();
    } else {
      renderPreviewList(chart);
      renderHistory(null, chart);
      result = runStrategy(strategyId, chart.bars, params, { startTime: toStartSec(backtestStart) });
      chart.setStrategyView(result, []);
      // AI 策略：把入场 / 止损 / 止盈 / 支撑 / 阻力标到主图（普通策略会清空这组线）
      const aiSpec = STRATEGIES[strategyId] && STRATEGIES[strategyId].spec;
      chart.setAiLevels(aiSpec ? levelList(aiSpec, params, chart.bars, result) : []);
      const bs = result.stats;
      // 开始时间（用户填的）与首根参与 K 线（数据决定的）是两件事，分开说清楚
      const firstT = chart.bars.length ? chart.bars[0].t : NaN;
      const reqT = toStartSec(backtestStart);
      const tooEarly = reqT > 0 && Number.isFinite(firstT) && reqT < firstT;
      btAlign.style.display = tooEarly ? '' : 'none';
      btHint.classList.toggle('warn', tooEarly || !bs.startTime);
      if (!bs.startTime) {
        btHintText.textContent = '该时间之后没有 K 线，请调早开始时间或点「全部」';
      } else if (tooEarly) {
        btHintText.textContent = `开始时间早于图表数据：${chart.interval} 最早只到 ${fmtDT(firstT)}`
          + `（共 ${chart.bars.length} 根）。向左拖动图表可加载更早历史，或点「对齐到最早一根」。`;
      } else if (!reqT || reqT <= firstT) {
        btHintText.textContent = `从图表最早一根开始 · ${fmtDT(bs.startTime)} · 参与 ${bs.barsUsed} 根`;
      } else {
        btHintText.textContent = `首根参与 K 线 ${fmtDT(bs.startTime)}（不早于开始时间）· 参与 ${bs.barsUsed} 根`;
      }
      renderHeadBacktest(result);
      renderStats(result);
      renderTrades(result, chart);
      renderOrders(chart);
      applyLayout();
      placeDetails();
    }
    persist();
  }
  /**
   * 对外入口：重建列表 / 搬移详情都会让内部滚动条归 0，所以进来先快照、
   * 出去（含提前 return 与异常）再还原，用户滚到哪儿就停在哪儿。
   */
  function apply() {
    const saved = captureScroll();
    try {
      applyCore();
    } finally {
      restoreScroll(saved);
    }
  }

  /** 行情/参数变化时重算；节流，避免逐笔推送把整张图反复重画 */
  const refresh = throttle(apply, 200);

  function syncVisibility() {
    root.classList.toggle('show', opened);
    btn.classList.toggle('active', opened);
    root.setAttribute('aria-hidden', String(!opened));
  }

  function setOpen(next) {
    if (opened === next) return;
    opened = next;
    syncVisibility();
    persist();
    // 与多空战场互斥：策略列展开时收起战场列（两者都占 .workspace 右侧槽位）
    if (next && typeof opts.onOpen === 'function') opts.onOpen();
    // 通知外层重排右侧槽位（自选 ↔ 面板），开与关都要发
    if (typeof opts.onChange === 'function') opts.onChange(opened);
    apply();
    requestAnimationFrame(() => { for (const c of getAllCharts()) c.resize(); });
  }

  syncMode();
  renderDesc();
  renderParams();
  syncVisibility();
  apply();

  // 恢复上次 AI 解析的展示（规格仍注册着才显示；被淘汰/删除的就静默丢掉）
  const lastAi = loadLS(AI_LAST, null);
  if (lastAi && lastAi.specId) {
    if (lastAi.text && !aiInput.value) { aiInput.value = lastAi.text; growInput(); }
    if (STRATEGIES[lastAi.specId]) {
      renderAiCard(lastAi);
      aiState.className = 'sp-ai-state';
      aiState.textContent = aiCount ? '上次解析已恢复' : '本机模型 · 约 10 秒';
    }
  }

  return {
    toggle: () => setOpen(!opened),
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen: () => opened,
    refresh,
    apply,
    getResult: () => result,
    getMode: () => mode,
    setMode(next) {
      mode = ['backtest', 'create', 'live'].includes(next) ? next : 'backtest';
      syncMode();
      persist();
      apply();
    },
    getOrders: () => orders,
    createOrder: createNewOrder,
    /** 选中某个策略类型（含 AI 策略）；供测试与「重新载入」复用 */
    useStrategy(id) {
      if (!STRATEGIES[id]) return false;
      selectStrategy(id);
      return true;
    },
    selectOrder(id) {
      if (!orders.some((o) => o.id === id)) return false;
      selectedId = id;
      orderHidden = false;
      persist();
      apply();
      return true;
    },
    /* 挂单手工干预：返回 { ok, errors }，失败时引擎已回滚 */
    editAddOrder(orderId, layer, patch) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = editAddOrder(o, layer, patch);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    editTakeProfit(orderId, price) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = editTakeProfit(o, price);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    markAddFilled(orderId, layer) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = markAddFilled(o, layer);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    unfillAdd(orderId, layer) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = unfillManualAdd(o, layer);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    addExtraOrder(orderId, price, amount) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = addExtraOrder(o, price, amount);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    removeExtraOrder(orderId, extraId) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = removeExtraOrder(o, extraId);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    deleteAddOrder(orderId, layer) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = deleteAddOrder(o, layer);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    restoreAddOrder(orderId, layer) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = restoreAddOrder(o, layer);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    sellProfitableLayer(orderId, layer) {
      const o = orders.find((x) => x.id === orderId);
      if (!o) return { ok: false, errors: ['策略单不存在'] };
      const r = sellProfitableLayer(o, layer);
      if (r.ok) { persistOrders(); apply(); }
      return r;
    },
    layerSellQuote(orderId, layer, price) {
      const o = orders.find((x) => x.id === orderId);
      return o ? layerSellQuote(o, layer, { price })
        : { sellable: false, reason: '策略单不存在' };
    },
    /* ---------- 分屏共享（app.js 调用） ---------- */
    /** 把主进程的权威策略单应用到本窗口（写者照常继续推进） */
    applyRemoteOrders(list) {
      if (!Array.isArray(list)) return false;
      const next = JSON.parse(JSON.stringify(list));
      if (JSON.stringify(next) === JSON.stringify(orders)) return false;
      applyingRemote = true;
      try {
        orders = next;
        nextNo = renumberOrders(orders);
        if (!orders.some((o) => o.id === selectedId)) selectedId = orders[0] ? orders[0].id : null;
        apply();
      } finally {
        applyingRemote = false;
      }
      return true;
    },
    /** 写者交接：主窗口关掉后由副窗口接任撮合 */
    setOwner(next) {
      const v = !!next;
      if (v === ownerNow) return;
      ownerNow = v;
      if (ownerNow) apply();      // 接任时立刻按最新行情补一轮
    },
    isOwner: () => ownerNow,
    getParams: () => ({ ...params }),
    setParams(next) {
      params = normalizeStrategyParams(strategyId, next);
      renderParams();
      apply();
    },
  };
}
