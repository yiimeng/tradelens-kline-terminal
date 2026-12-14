/* 右侧「多空战场」侧栏：与策略面板互斥，和自选列表共用 .workspace 的右侧槽位。
 * 展开时自选让位，收起后自选自动回来（外层 app.js::syncRightSlot 负责）。
 *
 * 数据由父窗口当前的激活 K 线驱动：加密交易对 → iframe 内实时战场；
 * 其它市场（A股 / 港股 / 美股 / 指数 / 外汇 / 宏观）→ iframe 内占位并断开行情。
 * iframe 里跑的是 src/war/ 集成分支，两边只靠 postMessage 传标的，互不共享 JS 作用域。
 */

// 只认交易所合并式交易对：BTCUSDT / ETHBTC / SOLUSDC / DOGEFDUSD …
// 不放 USD 后缀，否则外汇 EURUSD 会被误判成加密交易对。
const PAIR_RE = /^[A-Z0-9]{2,20}(USDT|USDC|FDUSD|BFUSD|BUSD|TUSD|USDP|DAI|AEUR|EURI|BTC|ETH)$/;

export function isCryptoPair(symbol, market) {
  if (market && market !== 'crypto') return false;
  const s = String(symbol || '').toUpperCase();
  if (!s || s.startsWith('MACRO:')) return false;
  return PAIR_RE.test(s);
}

export function createWarPanel(opts = {}) {
  const root = document.getElementById('warPanel');
  const frame = document.getElementById('warFrame');
  // 入口在「收藏夹」菜单的第一项（顶栏不再有战场按钮），所以按钮是可选的
  const btn = document.getElementById('btnWar');
  const menuItem = document.querySelector('#favMenu .fav-item[data-ext="war"]');
  const noop = { toggle() {}, open() {}, close() {}, isOpen: () => false, sync() {} };
  if (!root || !frame) return noop;

  const getChart = opts.getChart || (() => null);
  const getMarket = opts.getMarket || (() => null);
  const getAllCharts = opts.getAllCharts || (() => []);
  const onOpen = typeof opts.onOpen === 'function' ? opts.onOpen : () => {};

  let opened = false;   // 默认收起：启动时策略列本来就占着第三列
  let ready = false;    // iframe load 完成，postMessage 才有接收方
  let lastKey = '';     // 去重：updateTopbar 会被行情频繁触发

  frame.addEventListener('load', () => {
    ready = true;
    lastKey = '';
    // iframe 重载后重新同步挂起状态，避免面板已关却因新文档自动恢复出声
    post({ type: 'tl:active', active: opened });
    sync();
    syncPrice();
  });

  function post(msg) {
    if (!ready || !frame.contentWindow) return;
    // app:// 自定义协议下 origin 不总是稳定，用 '*'；iframe 侧只接受 ev.source === parent
    frame.contentWindow.postMessage(msg, '*');
  }

  function sync() {
    if (!opened || !ready) return;
    const c = getChart();
    const symbol = c ? c.symbol : '';
    const market = getMarket();
    const theme = document.body.classList.contains('theme-dark') ? 'dark' : 'light';
    const ok = isCryptoPair(symbol, market);
    // theme 进 key：切主题时重发同一条消息，iframe 只换皮、不重连行情
    const key = `${ok ? 'S' : 'N'}|${symbol || ''}|${market || ''}|${theme}`;
    if (key === lastKey) return;
    lastKey = key;
    post(ok
      ? { type: 'tl:symbol', symbol, market, theme }
      : { type: 'tl:unsupported', symbol, market, theme });
  }

  /* 主图价格轴同步：滚轮缩放 / 拖拽价格轴都不走 chart.emitChange，
   * 因此低频轮询 scale.min/max/log + 同一组 _priceTicks，变化才推给 iframe。
   * 零侵入 chart.js，也不占用已被 saveDrawings 用掉的 chart.onChange。 */
  let lastAxis = '';
  function syncPrice() {
    if (!opened || !ready) return;
    const c = getChart();
    const pane = c && c.panes && c.panes[0];
    const s = pane && pane.scale;
    if (!s) return;
    let ticks = [];
    try { ticks = c._priceTicks(pane) || []; } catch { return; }
    const bars = c.bars || [];
    const lastBar = bars.length ? bars[bars.length - 1] : null;
    const last = Number.isFinite(c.livePrice) ? c.livePrice : (lastBar ? lastBar.c : NaN);
    const rising = lastBar ? lastBar.c >= lastBar.o : true;
    // 战场底色 / 双方颜色 / 实时价格线都跟主图同一套主题与涨跌色（支持 cn ↔ us 切换）
    const t = c.theme || {}, ud = c.colors || {};
    const palette = {
      bg: t.bg, panel: t.panel, border: t.border, grid: t.grid,
      text: t.text, axisText: t.axisText, muted: t.muted, accent: t.accent,
      up: ud.up, down: ud.down,
    };
    const data = {
      ticks, min: s.min, max: s.max, log: !!s.log, digits: c.digits || 2,
      last, rising, palette,
    };
    const key = JSON.stringify(data);
    if (key === lastAxis) return;
    lastAxis = key;
    post({ type: 'tl:priceAxis', ...data });
  }
  setInterval(syncPrice, 220);

  function syncVisibility() {
    root.classList.toggle('show', opened);
    if (btn) btn.classList.toggle('active', opened);
    if (menuItem) {
      menuItem.classList.toggle('on', opened);
      menuItem.setAttribute('aria-checked', String(opened));
    }
    root.setAttribute('aria-hidden', String(!opened));
  }

  function setOpen(next) {
    if (opened === next) return;
    opened = next;
    syncVisibility();
    // 通知外层重排右侧槽位（自选 ↔ 面板），开与关都要发
    if (typeof opts.onChange === 'function') opts.onChange(opened);
    if (opened) {
      onOpen();                                   // 互斥：收起策略列
      if (!frame.getAttribute('src')) frame.src = './war/index.html?embed=1';
    }
    // 侧栏关闭只是 display:none：iframe 的 AudioContext / 调度定时器不会自动停，
    // 必须显式通知挂起音频，否则关掉战场画面后战歌仍在播放。
    post({ type: 'tl:active', active: opened });
    sync();
    // 第三列宽度变化后，图表自己的 ResizeObserver 重算画布
    requestAnimationFrame(() => { for (const c of getAllCharts()) c.resize(); });
  }

  syncVisibility();

  return {
    toggle: () => setOpen(!opened),
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen: () => opened,
    sync,
  };
}
