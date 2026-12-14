/* 资金流向页：把 TheMarketMemo 的相对强度表翻译成「钱在往哪流、接下来往哪流」
 *
 * 独立全屏页，不占用图表区域。数据来自内置快照（src/data/market-memo.json），
 * 「刷新」按钮直连 Google Sheet 的 gviz CSV 端点取最新。
 */

import { el, clamp, hexA } from './util.js';
import {
  MEMO, SHEET_LABEL, analyze, modelFromSnapshot, fetchSheets, RISK_PARTS,
} from './memo.js';
import {
  SECTORS, loadBreadth, readCache, clearCache, breadthColor, breadthTextColor,
} from './breadth.js';
import {
  loadSentiment, loadSeries, readCache as readSentiCache, clearCache as clearSentiCache,
  ahrZone, fngZone, vixZone,
} from './sentiment.js';
import {
  loadCrypto, readCryptoCache, clearCryptoCache,
} from './cryptoflow.js';
/* 迷你 K 线要拉美股 ETF 日线：新浪为主、东财兜底，见 usdaily.js */
import { fetchUsDaily } from './usdaily.js';

/** 第 4 个 tab：不走 Google Sheet，数据来自交易所与 bitbo / 东财 */
const CRYPTO_TAB = 'Crypto';

const QUAD = {
  leading: { label: '领先', color: '#12a594', hint: '中期强 · 短期更强' },
  weakening: { label: '走弱', color: '#e0a33e', hint: '中期强 · 短期转弱' },
  improving: { label: '改善', color: '#3b82f6', hint: '中期弱 · 短期转强' },
  lagging: { label: '落后', color: '#d9534f', hint: '中期弱 · 短期更弱' },
};

const FLOW_IN = '#12a594';
const FLOW_OUT = '#d9534f';

const n0 = (v) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(0));
const n1 = (v) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(1));
const pctS = (v, d = 2) => (v == null || Number.isNaN(v) ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const price = (v) => (v == null ? '—' : v >= 1000 ? v.toFixed(0) : v.toFixed(2));
const signed = (v, d = 0) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}`);

const COLUMNS = [
  { key: 'ticker', label: '代码', w: 60 },
  { key: 'cn', label: '名称', w: 116 },
  { key: 'groupLabel', label: '分类', w: 104 },
  { key: 'price', label: '价格', w: 72, num: true, fmt: price },
  { key: 'chg1d', label: '1D%', w: 62, num: true, pct: true },
  { key: 'r20', label: '20R', w: 56, num: true, bar: 100, fmt: n0 },
  { key: 'r60', label: '60R', w: 56, num: true, bar: 100, fmt: n0 },
  { key: 'r120', label: '120R', w: 58, num: true, bar: 100, fmt: n0 },
  { key: 'rel20', label: 'REL20', w: 68, num: true, pct: true },
  { key: 'velPct', label: '流速', w: 56, num: true, bar: 100, fmt: n0 },
  { key: 'accPct', label: '加速', w: 56, num: true, bar: 100, fmt: n0 },
  { key: 'flowScore', label: '流向', w: 56, num: true, score: true },
  { key: 'forecastScore', label: '预测', w: 56, num: true, score: true },
  { key: 'quadrant', label: '象限', w: 62 },
];

function scoreColor(v) {
  if (v == null) return 'var(--muted)';
  if (v >= 65) return FLOW_IN;
  if (v >= 55) return 'rgba(18,165,148,0.72)';
  if (v >= 45) return 'var(--text-2)';
  if (v >= 35) return 'rgba(217,83,79,0.72)';
  return FLOW_OUT;
}

export function createFlowPage({ toast = () => {} } = {}) {
  let data = null;
  let tab = 'Assets';
  let sortKey = 'forecastScore';
  let dir = -1;
  let query = '';
  let loading = false;
  let rrgHits = [];
  let hover = null;
  // 市场宽度：首次进入要拉 500 只成分股日线（约 15s），之后走 12 小时缓存
  let breadthData = readCache();
  let breadthLoading = false;
  let breadthPct = 0;
  let breadthErr = '';
  // 宽度卡的时间窗口：1 年 / 3 年 / 全部（默认 3 年）。
  // 全历史 27 年压到 1300 像素 = 1 像素 5 个交易日，看着像红绿麻点，所以默认只看近 3 年。
  const BR_PRESETS = [['1年', 252], ['3年', 756], ['全部', 0]];
  let brSize = 756;               // 窗口内的交易日数（0 = 全部）
  let brStart = null;             // 窗口左端（小数，滚轮/拖动累加）；null = 贴住最新
  let brSpanEl = null;
  let brView = { start: 0, end: 0, maxStart: 0, size: 0, n: 0 };
  // 环境指标（VIX / 恐惧贪婪 / ahr999）：只取最新值，10 分钟缓存
  let senti = readSentiCache();
  let sentiLoading = false;
  let sentiErr = '';
  // 加密板块：持仓 / 费率 / 爆仓 / ETF，5 分钟缓存
  let crypto = readCryptoCache();
  let cryptoLoading = false;
  let cryptoErr = '';

  /* ---------------------------------------------------------------- DOM */

  const root = el('div', { class: 'flow-page', id: 'flowPage' });

  const updatedLabel = el('span', { class: 'flow-sub', text: '读取中…' });
  const tabBar = el('div', { class: 'flow-tabs' });
  const search = el('input', {
    class: 'flow-search', type: 'text', placeholder: '搜索代码 / 名称', spellcheck: 'false',
  });
  const btnRefresh = el('button', { class: 'flow-btn', title: '从 Google Sheet 拉取最新数据' }, '刷新');
  const btnClose = el('button', { class: 'flow-btn flow-close', title: '关闭（Esc）' }, '×');

  const head = el('header', { class: 'flow-head' }, [
    el('div', { class: 'flow-brand' }, [
      el('div', { class: 'flow-mark', html: '<svg viewBox="0 0 20 20" fill="none"><path d="M3 15V11M7 15V6.6M11 15v-5.2M15 15V4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M2.4 17.2h15.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" opacity=".45"/></svg>' }),
      el('div', { class: 'flow-titles' }, [
        el('div', { class: 'flow-title', text: '资金流向' }),
        updatedLabel,
      ]),
    ]),
    tabBar,
    el('div', { class: 'flow-tools' }, [search, btnRefresh, btnClose]),
  ]);

  const riskBox = el('section', { class: 'flow-card risk-card' });
  const verdictBox = el('section', { class: 'flow-card verdict-card' });
  const rrgCanvas = el('canvas', { class: 'rrg-canvas' });
  const rrgWrap = el('div', { class: 'rrg-wrap' }, [rrgCanvas]);
  const rrgTip = el('div', { class: 'rrg-tip' });
  const rrgCard = el('section', { class: 'flow-card rrg-card' }, [
    el('div', { class: 'card-head' }, [
      el('h3', { text: '相对强度轮动（RRG）' }),
      el('div', { class: 'quad-legend' }, Object.entries(QUAD).map(([k, q]) => el('span', { class: 'ql' }, [
        el('i', { style: `background:${q.color}` }), q.label,
      ]))),
    ]),
    rrgWrap,
    rrgTip,
  ]);
  const listBox = el('section', { class: 'flow-card lists-card' });
  // 环境指标：三张紧凑小卡（VIX / 恐惧贪婪 / ahr999）
  const envVix = el('section', { class: 'flow-card env-card' });
  const envFng = el('section', { class: 'flow-card env-card' });
  const envAhr = el('section', { class: 'flow-card env-card' });
  const envRow = el('div', { class: 'flow-row-env' }, [envVix, envFng, envAhr]);
  const sectorBox = el('section', { class: 'flow-card sector-card' });
  const breadthCanvas = el('canvas', { class: 'breadth-canvas' });
  const breadthBox = el('section', { class: 'flow-card breadth-card' });
  const tableBox = el('section', { class: 'flow-card table-card' });
  const body = el('div', { class: 'flow-body' }, [
    el('div', { class: 'flow-row-top' }, [riskBox, verdictBox]),
    envRow,
    el('div', { class: 'flow-row-mid' }, [rrgCard, listBox]),
    breadthBox,
    sectorBox,
    tableBox,
  ]);
  // 加密板块单独一块，切到第 4 个 tab 时顶替 body
  const cryptoBody = el('div', { class: 'flow-body crypto-body' });
  cryptoBody.style.display = 'none';

  root.appendChild(head);
  root.appendChild(body);
  root.appendChild(cryptoBody);
  document.body.appendChild(root);

  /* -------------------------------------------------- ETF 悬停迷你 K 线 */
  /* 鼠标停在代码/名称上，浮出一张半透明的近 30 日 K 线，跟着指针走。
     数据走东财日线（`{TICKER}.US`），同一个标的只拉一次，之后走内存 + 磁盘缓存。 */

  const ETF_W = 212;
  const ETF_H = 136;

  const etfPop = el('div', { class: 'etf-pop' }, [
    el('div', { class: 'etf-pop-head' }),
    el('div', { class: 'etf-pop-big' }),
    el('canvas', { class: 'etf-pop-canvas' }),
    el('div', { class: 'etf-pop-stats' }),
  ]);
  root.appendChild(etfPop);
  const etfHead = etfPop.querySelector('.etf-pop-head');
  const etfBigVal = etfPop.querySelector('.etf-pop-big');
  const etfCanvas = etfPop.querySelector('.etf-pop-canvas');
  const etfStats = etfPop.querySelector('.etf-pop-stats');

  const etfCache = new Map();     // symbol -> Promise<bars[]|null>
  let etfCur = null;

  function hideEtf() {
    etfCur = null;
    etfPop.classList.remove('show');
    etfPop.classList.remove('wide');
  }

  function placeEtf(x, y) {
    const pad = 16;
    const w = etfPop.offsetWidth || ETF_W;
    const h = etfPop.offsetHeight || ETF_H;
    let left = x + pad;
    let top = y + pad;
    if (left + w > window.innerWidth - 8) left = x - w - pad;
    if (top + h > window.innerHeight - 8) top = y - h - pad;
    // 兜底夹在视口内：表格行可能在屏幕外（滚动/键盘操作），别把浮层丢出去
    left = clamp(left, 6, Math.max(6, window.innerWidth - w - 6));
    top = clamp(top, 6, Math.max(6, window.innerHeight - h - 6));
    etfPop.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }

  function setEtfHead(title, sub, chg, unit) {
    etfHead.textContent = '';
    etfHead.appendChild(el('b', { text: title }));
    if (sub) etfHead.appendChild(el('span', { class: 'sub', text: sub }));
    if (chg != null && Number.isFinite(chg)) {
      etfHead.appendChild(el('i', {
        class: chg >= 0 ? 'up' : 'down',
        // 分数类指标（风险偏好）用「分」，其余用百分比
        text: `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}${unit === 'pt' ? ' 分' : '%'}`,
      }));
    }
  }

  /**
   * 画迷你图。kind：
   *   'bars' —— 单只 ETF 的日线蜡烛（有 OHLC）
   *   'line' —— 归一化曲线：板块等权指数 / 成对相对强弱（只有 {t, v}，画线更诚实）
   */
  function drawMini(kind, list, msg) {
    const cv = etfCanvas;
    const dpr = window.devicePixelRatio || 1;
    const W = ETF_W - 20;
    const H = 96;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    if (!list || !list.length) {
      if (msg) {
        const cs = getComputedStyle(document.body);
        g.fillStyle = cs.getPropertyValue('--muted').trim() || '#7a828f';
        g.font = '10px -apple-system, "PingFang SC", sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(msg, W / 2, H / 2);
      }
      return;
    }

    const cs = getComputedStyle(document.body);
    const up = cs.getPropertyValue('--up').trim() || '#f23645';
    const down = cs.getPropertyValue('--down').trim() || '#089981';
    const padY = 5;

    if (kind === 'line') {
      const vs = list.map((p) => p.v);
      const lo = Math.min(...vs);
      const hi = Math.max(...vs);
      const span = hi - lo || 1;
      const Y = (v) => padY + ((hi - v) / span) * (H - padY * 2);
      const X = (i) => 1 + (i / Math.max(1, list.length - 1)) * (W - 2);
      const col = vs[vs.length - 1] >= vs[0] ? up : down;

      g.beginPath();
      list.forEach((p, i) => { if (i === 0) g.moveTo(X(i), Y(p.v)); else g.lineTo(X(i), Y(p.v)); });
      g.lineTo(X(list.length - 1), H);
      g.lineTo(X(0), H);
      g.closePath();
      g.fillStyle = hexA(col, 0.14);
      g.fill();

      g.beginPath();
      list.forEach((p, i) => { if (i === 0) g.moveTo(X(i), Y(p.v)); else g.lineTo(X(i), Y(p.v)); });
      g.strokeStyle = col;
      g.lineWidth = 1.4;
      g.stroke();
      return;
    }

    const lo = Math.min(...list.map((b) => b.l));
    const hi = Math.max(...list.map((b) => b.h));
    const span = hi - lo || 1;
    const Y = (v) => padY + ((hi - v) / span) * (H - padY * 2);
    const step = W / list.length;
    const bw = Math.max(1, Math.round(step * 0.62));

    for (let i = 0; i < list.length; i += 1) {
      const b = list[i];
      const cx = Math.round(i * step + step / 2) + 0.5;
      const col = b.c >= b.o ? up : down;
      g.strokeStyle = col;
      g.fillStyle = col;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(cx, Y(b.h));
      g.lineTo(cx, Y(b.l));
      g.stroke();
      const y0 = Y(Math.max(b.o, b.c));
      const y1 = Y(Math.min(b.o, b.c));
      g.fillRect(cx - bw / 2, y0, bw, Math.max(1, y1 - y0));
    }
  }

  /* ---------------------------------------------------- 美股 ETF 日线取数
   *
   * 数据源换过三轮，每轮都是被网络逼出来的：
   *   1) Yahoo   —— 国内 429 或直接连不上，整片变成「无数据」
   *   2) 东财    —— 能用，但 kline 路径并发几次就被限流（同一主机的 stock/get
   *                 还活着，只有 kline/get 开始空响应），而且首次要先 searchapi 解析 secid
   *   3) 新浪    —— 国内直连、一次请求返回全部历史（SPY 到 2001 年共 6 千多根），
   *                 ETF 覆盖齐全（VNQ/VNM/AMLP/BILS/CPER/IBIT 都有），现在做主力
   *
   * 具体取数在 usdaily.js：新浪 → 东财（东财内部还会落腾讯），时间统一成北京 00:00，
   * 和 feed.js 的 emTime / txTimeDay 同口径，所以按日对齐不会错位一天。
   * 这里只留 400 根：迷你图取 30 根、宽版对比要 1 年（≈250 交易日），再多用不上。
   */

  function fetchEtfDaily(ticker) {
    return fetchUsDaily(ticker, { keep: 400 });
  }

  /* 失败重试窗口：成功/失败都缓存，但失败的在 60 秒后允许重打，
     否则网络恢复后要重启应用才能再看到图 */
  const ETF_RETRY_MS = 60 * 1000;
  const etfRetry = new Map();     // ticker -> 上次失败时间

  function ensureEtf(ticker) {
    const failedAt = etfRetry.get(ticker);
    const fresh = failedAt && Date.now() - failedAt > ETF_RETRY_MS;
    if (etfCache.has(ticker) && !fresh) return etfCache.get(ticker);
    if (fresh) etfRetry.delete(ticker);

    const p = fetchEtfDaily(ticker).catch(() => {
      etfRetry.set(ticker, Date.now());
      return null;
    });
    etfCache.set(ticker, p);
    return p;
  }

  /** 宽版浮层里叠加的对比曲线（SPY / QQQ / BTC），要一年数据，单独一份缓存 */
  function ensureOverlay(ticker) {
    const key = `ov:${ticker}`;
    if (!etfCache.has(key)) {
      etfCache.set(key, fetchEtfDaily(ticker).catch(() => null));
    }
    return etfCache.get(key);
  }

  /** 把叠加序列按日对齐到主序列的时间轴（返回与 rows 等长的数组，缺的为 null）；
   *  norm=true 时归一化到起点 100，这样 SPY/QQQ 两个不同价位能放同一个轴。 */
  function alignOverlay(rows, bars, norm) {
    const out = new Array(rows.length).fill(null);
    if (!bars || !bars.length) return out;
    const byDay = new Map();
    for (const b of bars) byDay.set(Math.floor(b.t / 86400) * 86400, b.c);
    let base = null;
    rows.forEach((r, i) => {
      const key = Math.floor(r[0] / 86400) * 86400;
      let v = byDay.get(key);
      for (let k = 1; v == null && k <= 4; k += 1) v = byDay.get(key - k * 86400);
      if (v == null) return;
      if (norm) {
        if (base == null) base = v;
        v = (v / base) * 100;
      }
      out[i] = v;
    });
    return out;
  }

  /**
   * 统一的浮层入口。cfg: { key, title, sub, kind, load }
   * `key` 用来判断「鼠标是否已经换到别的标的」，异步回来时防止串图。
   */
  async function showMini(cfg, x, y) {
    etfCur = cfg.key;
    etfPop.classList.remove('wide');
    setEtfHead(cfg.title, cfg.sub, null);
    drawMini(cfg.kind, null, '加载中…');
    placeEtf(x, y);
    etfPop.classList.add('show');

    // load 里可能有网络异常，别让它把浮层永远停在「加载中…」
    let list = null;
    try {
      list = await cfg.load();
    } catch {
      list = null;
    }
    if (etfCur !== cfg.key) return;      // 鼠标已经移开/换标的
    if (!list || !list.length) {
      // 「接口挂了」和「这只票本来就没数据」要分开说，否则用户会以为是代码写错了
      const dead = cfg.reason ? cfg.reason() : null;
      drawMini(cfg.kind, null, dead ? '数据源不可用' : '无数据');
      return;
    }
    const first = cfg.kind === 'bars' ? (list[0].o || list[0].c) : list[0].v;
    const last = cfg.kind === 'bars' ? list[list.length - 1].c : list[list.length - 1].v;
    const chg = cfg.unit === 'pt' ? (last - first) : (last / first - 1) * 100;
    setEtfHead(cfg.title, cfg.sub, chg, cfg.unit);
    drawMini(cfg.kind, list);
  }

  const etfCfg = (ticker) => ({
    key: `etf:${ticker}`,
    title: ticker,
    sub: '',
    kind: 'bars',
    load: () => ensureEtf(ticker).then((b) => (b ? b.slice(-30) : null)),
    reason: () => etfRetry.get(ticker) || null,
  });

  /** 板块等权指数：把这个板块里最多 6 只 ETF 各自归一化后按日平均 */
  const SECTOR_MEMBERS = 8;   // 板块等权最多用这么多只（板块最多 19 只，全拉太多请求）
  const sectorIdxCache = new Map();
  function ensureSectorIndex(sec) {
    if (!sectorIdxCache.has(sec.key)) {
      sectorIdxCache.set(sec.key, (async () => {
        const members = (data ? data.items : [])
          .filter((it) => `${it.sheet}::${it.section}::${it.group}` === sec.key)
          .slice(0, SECTOR_MEMBERS);
        const bars = await Promise.all(members.map((m) => ensureEtf(m.ticker)));
        const valid = bars.filter((b) => b && b.length);
        if (!valid.length) return null;
        const byDay = new Map();
        for (const b of valid) {
          const base = b[0].c || b[0].o;
          if (!base) continue;
          for (const row of b) {
            const day = Math.floor(row.t / 86400) * 86400;
            if (!byDay.has(day)) byDay.set(day, []);
            byDay.get(day).push(row.c / base);
          }
        }
        return [...byDay.keys()].sort().slice(-30).map((t) => {
          const arr = byDay.get(t);
          return { t, v: arr.reduce((a, b) => a + b, 0) / arr.length };
        });
      })());
    }
    return sectorIdxCache.get(sec.key);
  }

  /** 成对相对强弱：A/B 的比值曲线（风险偏好那 7 个分量用的就是它） */
  function ensurePair(pair) {
    const key = `pair:${pair[0]}/${pair[1]}`;
    if (!etfCache.has(key)) {
      etfCache.set(key, (async () => {
        const [a, b] = await Promise.all([ensureEtf(pair[0]), ensureEtf(pair[1])]);
        if (!a || !b) return null;
        const bByDay = new Map();
        for (const row of b) bByDay.set(Math.floor(row.t / 86400) * 86400, row.c);
        const out = [];
        for (const row of a) {
          const day = Math.floor(row.t / 86400) * 86400;
          const den = bByDay.get(day);
          if (den && row.c) out.push({ t: day, v: row.c / den });
        }
        return out.slice(-30);
      })());
    }
    return etfCache.get(key);
  }

  /** 风险偏好总分的历史：把 7 个分量的「20 日相对强弱」逐日重算再加权，
   *  口径和 memo.js 的 riskAppetite 完全一致（score = 50 + d*3，按权重归一）。 */
  const RISK_TICKERS = [...new Set(RISK_PARTS.flatMap((p) => p.pair))];
  const RISK_LOOKBACK = 20;

  function ensureRiskSeries() {
    const cacheKey = 'risk:score';
    if (!etfCache.has(cacheKey)) {
      etfCache.set(cacheKey, (async () => {
        const lists = await Promise.all(RISK_TICKERS.map((t) => ensureEtf(t)));
        const maps = new Map();
        RISK_TICKERS.forEach((t, i) => {
          const b = lists[i];
          if (!b || !b.length) return;
          const m = new Map();
          for (const row of b) m.set(Math.floor(row.t / 86400) * 86400, row.c);
          maps.set(t, m);
        });
        // 用最长的一条序列当交易日骨架
        let skel = null;
        for (const b of lists) if (b && (!skel || b.length > skel.length)) skel = b;
        if (!skel) return null;
        const days = skel.map((r) => Math.floor(r.t / 86400) * 86400);
        const out = [];
        for (let i = RISK_LOOKBACK; i < days.length; i += 1) {
          const day = days[i];
          const base = days[i - RISK_LOOKBACK];
          let sum = 0;
          let wsum = 0;
          for (const part of RISK_PARTS) {
            const ma = maps.get(part.pair[0]);
            const mb = maps.get(part.pair[1]);
            if (!ma || !mb) continue;
            const a1 = ma.get(day);
            const a0 = ma.get(base);
            const b1 = mb.get(day);
            const b0 = mb.get(base);
            if (!a1 || !a0 || !b1 || !b0) continue;
            const d = ((a1 / a0 - 1) - (b1 / b0 - 1)) * 100;
            sum += clamp(50 + d * 3, 0, 100) * part.weight;
            wsum += part.weight;
          }
          if (wsum > 0) out.push({ t: day, v: sum / wsum });
        }
        return out.slice(-30);
      })());
    }
    return etfCache.get(cacheKey);
  }

  /** 给节点挂悬停浮层；makeCfg 每次悬停时求值（板块/成分数据可能刷新） */
  function bindMini(node, makeCfg, opts = {}) {
    if (!opts.plain) node.classList.add('etf-hover');
    node.addEventListener('mouseenter', (e) => {
      const cfg = makeCfg();
      if (!cfg) return;
      if (cfg.big) showBig(cfg, e.clientX, e.clientY);
      else showMini(cfg, e.clientX, e.clientY);
    });
    node.addEventListener('mousemove', (e) => { placeEtf(e.clientX, e.clientY); });
    node.addEventListener('mouseleave', hideEtf);
    return node;
  }

  /** 给「代码 / 名称」挂悬停（表格单元格、列表行都用这一个） */
  function bindEtfHover(node, ticker) {
    if (!ticker) return node;
    return bindMini(node, () => etfCfg(ticker));
  }

  /** 板块名称：悬停看这个板块的等权指数 */
  function bindSectorHover(node, sec) {
    if (!sec) return node;
    return bindMini(node, () => ({
      key: `sec:${sec.key}`,
      title: sec.label,
      sub: `${Math.min(sec.n, SECTOR_MEMBERS)} 只等权`,
      kind: 'line',
      load: () => ensureSectorIndex(sec),
    }));
  }

  /** 风险偏好分量：悬停看这对标的的相对强弱 */
  function bindRiskHover(node, part) {
    if (!part || !part.pair) return node;
    return bindMini(node, () => ({
      key: `risk:${part.key}`,
      title: part.label,
      sub: `${part.pair[0]}/${part.pair[1]}`,
      kind: 'line',
      load: () => ensurePair(part.pair),
    }));
  }

  /* ---- 宽版浮层：环境指标（VIX / 恐惧贪婪 / ahr999）用，约半页宽、带刻度和统计 ---- */

  const fmtNum = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));
  /** 右轴刻度：上万用 k 缩写（BTC 8 万这种），否则按位数 */
  const fmtAxis = (v, d = 0) => {
    if (v == null || !Number.isFinite(v)) return '—';
    if (Math.abs(v) >= 10000) return `${(v / 1000).toFixed(1)}k`;
    return v.toFixed(d);
  };

  function ensureSentiSeries() {
    if (!etfCache.has('senti')) etfCache.set('senti', loadSeries().catch(() => null));
    return etfCache.get('senti');
  }

  /** 取某个指标最近 N 天的序列（sentiment.js 里已有全历史缓存） */
  async function sentiWindow(key, days) {
    const s = await ensureSentiSeries();
    if (!s || !Array.isArray(s[key]) || !s[key].length) return null;
    const rows = s[key];
    const lastT = rows[rows.length - 1][0];
    return rows.filter((r) => r[0] >= lastT - days * 86400);
  }

  function setBigHead(cfg, rows, overlays) {
    etfHead.textContent = '';
    etfHead.appendChild(el('b', { text: cfg.title }));
    etfHead.appendChild(el('span', { class: 'sub', text: cfg.sub }));
    for (const o of overlays || []) {
      etfHead.appendChild(el('span', { class: 'ov', style: `color:${o.color}`, text: o.label }));
    }
    etfBigVal.textContent = '';
    if (!rows || rows.length < 2) return;
    const cur = rows[rows.length - 1][1];
    const prev = rows[rows.length - 2][1];
    const col = cfg.tone ? cfg.tone(cur) : 'var(--text)';
    etfBigVal.appendChild(el('b', { style: `color:${col}`, text: fmtNum(cur, cfg.digits) }));
    etfBigVal.appendChild(el('span', { class: 'unit', text: cfg.unitLabel || '' }));
    const d = cur - prev;
    etfBigVal.appendChild(el('i', {
      class: d >= 0 ? 'up' : 'down',
      text: `前值 ${fmtNum(prev, cfg.digits)} · ${d >= 0 ? '+' : ''}${fmtNum(d, cfg.digits)}`,
    }));
  }

  function setBigStats(cfg, rows) {
    etfStats.textContent = '';
    if (!rows || rows.length < 2) return;
    const vals = rows.map((r) => r[1]);
    const cur = vals[vals.length - 1];
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const pct = (vals.filter((v) => v <= cur).length / vals.length) * 100;
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const items = [
      ['均值', fmtNum(mean, cfg.digits)],
      ['分位', `${pct.toFixed(0)}%`],
      ['区间', `${fmtNum(lo, cfg.digits)} ~ ${fmtNum(hi, cfg.digits)}`],
      ['样本', `${rows.length} 天`],
      ...(cfg.extra ? cfg.extra(rows) : []),
    ];
    for (const [k, v] of items) {
      etfStats.appendChild(el('div', { class: 'sb' }, [
        el('span', { class: 'k', text: k }),
        el('span', { class: 'v', text: v }),
      ]));
    }
  }

  function drawBig(rows, cfg, msg, overlays) {
    const cv = etfCanvas;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(260, etfPop.clientWidth - 24);
    const H = 214;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const cs = getComputedStyle(document.body);
    const muted = cs.getPropertyValue('--muted').trim() || '#7a828f';
    const up = cs.getPropertyValue('--up').trim() || '#f23645';
    const down = cs.getPropertyValue('--down').trim() || '#089981';

    if (!rows || rows.length < 2) {
      if (msg) {
        g.fillStyle = muted;
        g.font = '11px -apple-system, "PingFang SC", sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(msg, W / 2, H / 2);
      }
      return;
    }

    const ovs = (overlays || []).filter((o) => o.vals && o.vals.some((v) => v != null));
    const padL = 42;        // 左轴（指标值）
    const padR = 54;        // 右轴（叠加曲线）
    const padT = ovs.length && cfg.ovLabel ? 20 : 12;
    const padB = 16;
    const pw = W - padL - padR;
    const ph = H - padT - padB;

    const vals = rows.map((r) => r[1]);
    const refs = (cfg.refs || []).map((r) => r.v);
    const lo0 = Math.min(...vals, ...refs);
    const hi0 = Math.max(...vals, ...refs);
    const padY = (hi0 - lo0) * 0.08 || 1;
    const lo = lo0 - padY;
    const hi = hi0 + padY;
    const Y = (v) => padT + ((hi - v) / (hi - lo)) * ph;
    const X = (i) => padL + (i / (rows.length - 1)) * pw;

    // 右轴范围（叠加的 SPY/QQQ/BTC）
    let lo2 = 0;
    let hi2 = 1;
    if (ovs.length) {
      const all = ovs.flatMap((o) => o.vals.filter((v) => v != null));
      lo2 = Math.min(...all);
      hi2 = Math.max(...all);
      const p2 = (hi2 - lo2) * 0.08 || 1;
      lo2 -= p2;
      hi2 += p2;
    }
    const Y2 = (v) => padT + ((hi2 - v) / (hi2 - lo2)) * ph;
    const v2AtY = (y) => hi2 - ((y - padT) / ph) * (hi2 - lo2);

    // 网格 + 左右两套刻度（共用格线）
    g.font = '9px ui-monospace, Menlo, monospace';
    g.textBaseline = 'middle';
    for (let k = 0; k <= 4; k += 1) {
      const v = lo + ((hi - lo) * k) / 4;
      const y = Math.round(Y(v)) + 0.5;
      g.strokeStyle = 'rgba(127,127,127,0.16)';
      g.beginPath();
      g.moveTo(padL, y);
      g.lineTo(padL + pw, y);
      g.stroke();
      g.fillStyle = muted;
      g.textAlign = 'right';
      g.fillText(fmtNum(v, cfg.digits), padL - 6, y);
      if (ovs.length) {
        g.textAlign = 'left';
        g.fillText(fmtAxis(v2AtY(y), cfg.ovDigits == null ? 0 : cfg.ovDigits), padL + pw + 6, y);
      }
    }

    // 参考线（VIX 的 15/20/30、ahr999 的 0.45/1.2…）
    if (cfg.refs && cfg.refs.length) {
      g.save();
      g.setLineDash([3, 3]);
      g.font = '9px -apple-system, "PingFang SC", sans-serif';
      g.textAlign = 'left';
      for (const rf of cfg.refs) {
        const y = Math.round(Y(rf.v)) + 0.5;
        if (y < padT || y > padT + ph) continue;
        g.strokeStyle = 'rgba(127,127,127,0.45)';
        g.beginPath();
        g.moveTo(padL, y);
        g.lineTo(padL + pw, y);
        g.stroke();
        g.fillStyle = muted;
        g.fillText(rf.t, padL + 3, y - 6);
      }
      g.restore();
    }

    const col = cfg.tone ? cfg.tone(vals[vals.length - 1]) : (vals[vals.length - 1] >= vals[0] ? up : down);

    // 主指标：淡面积
    g.beginPath();
    rows.forEach((r, i) => { if (i === 0) g.moveTo(X(i), Y(r[1])); else g.lineTo(X(i), Y(r[1])); });
    g.lineTo(X(rows.length - 1), padT + ph);
    g.lineTo(X(0), padT + ph);
    g.closePath();
    g.globalAlpha = 0.10;
    g.fillStyle = col;
    g.fill();
    g.globalAlpha = 1;

    // 叠加曲线（细线，画在主指标下面一层之后）
    for (const o of ovs) {
      g.strokeStyle = o.color;
      g.lineWidth = 1.35;
      g.globalAlpha = 1;
      g.setLineDash([4, 3]);
      g.beginPath();
      let started = false;
      o.vals.forEach((v, i) => {
        if (v == null) { started = false; return; }
        const x = X(i);
        const y = Y2(v);
        if (!started) { g.moveTo(x, y); started = true; } else g.lineTo(x, y);
      });
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
    }

    // 主指标：实线
    g.beginPath();
    rows.forEach((r, i) => { if (i === 0) g.moveTo(X(i), Y(r[1])); else g.lineTo(X(i), Y(r[1])); });
    g.strokeStyle = col;
    g.lineWidth = 1.6;
    g.lineJoin = 'round';
    g.stroke();

    g.beginPath();
    g.arc(X(rows.length - 1), Y(vals[vals.length - 1]), 2.6, 0, Math.PI * 2);
    g.fillStyle = col;
    g.fill();

    // 右轴说明
    if (ovs.length && cfg.ovLabel) {
      g.fillStyle = muted;
      g.font = '8.5px -apple-system, "PingFang SC", sans-serif';
      g.textAlign = 'right';
      g.textBaseline = 'top';
      g.fillText(cfg.ovLabel, W - 2, 1);
    }

    // 底部日期
    g.fillStyle = muted;
    g.font = '9px ui-monospace, Menlo, monospace';
    g.textBaseline = 'top';
    for (let k = 0; k < 5; k += 1) {
      const i = Math.round((k / 4) * (rows.length - 1));
      const d = new Date(rows[i][0] * 1000).toISOString();
      g.textAlign = k === 0 ? 'left' : (k === 4 ? 'right' : 'center');
      g.fillText(`${d.slice(2, 4)}/${d.slice(5, 7)}`, X(i), padT + ph + 5);
    }
  }

  async function showBig(cfg, x, y) {
    etfCur = cfg.key;
    etfPop.classList.add('wide');
    setBigHead(cfg, null);
    etfStats.textContent = '';
    drawBig(null, cfg, '加载中…');
    placeEtf(x, y);
    etfPop.classList.add('show');

    const rows = await cfg.load();
    if (etfCur !== cfg.key) return;
    if (!rows || rows.length < 2) { drawBig(null, cfg, '无数据'); return; }
    setBigHead(cfg, rows);
    setBigStats(cfg, rows);
    drawBig(rows, cfg, null, []);

    if (!cfg.overlay || !cfg.overlay.length) return;
    const bars = await Promise.all(cfg.overlay.map((o) => ensureOverlay(o.sym)));
    if (etfCur !== cfg.key) return;
    const ovs = cfg.overlay
      .map((o, i) => ({ ...o, vals: alignOverlay(rows, bars[i], o.norm) }))
      .filter((o) => o.vals.some((v) => v != null));
    setBigHead(cfg, rows, ovs);
    drawBig(rows, cfg, null, ovs);
  }

  /* 三张环境指标卡：整卡可悬停（标题/数值/条形都行），出宽版浮层 */
  const envCfg = { vix: null, fng: null, ahr: null };
  bindMini(envVix, () => envCfg.vix, { plain: true });
  bindMini(envFng, () => envCfg.fng, { plain: true });
  bindMini(envAhr, () => envCfg.ahr, { plain: true });

  // 页面滚动后浮层位置会错，直接收起来
  root.addEventListener('scroll', hideEtf, true);

  /* -------------------------------------------------------------- 事件 */

  for (const name of MEMO.sheets) {
    tabBar.appendChild(el('button', {
      class: 'flow-tab', 'data-tab': name, text: SHEET_LABEL[name],
      onclick: () => { tab = name; query = ''; search.value = ''; render(); },
    }));
  }
  // 第 4 个 tab：加密板块（不来自 Google Sheet）
  tabBar.appendChild(el('button', {
    class: 'flow-tab', 'data-tab': CRYPTO_TAB, text: '加密货币',
    onclick: () => { tab = CRYPTO_TAB; query = ''; search.value = ''; render(); },
  }));

  btnClose.addEventListener('click', () => close());
  btnRefresh.addEventListener('click', () => refresh());
  search.addEventListener('input', () => { query = search.value.trim().toLowerCase(); renderTable(); });

  // 捕获阶段拦 Esc，避免落到图表快捷键：直接关整页
  window.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      close();
    }
  }, true);

  rrgCanvas.addEventListener('mousemove', (e) => {
    const r = rrgCanvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    let best = null;
    let bd = 18;
    for (const h of rrgHits) {
      const d = Math.hypot(h.x - mx, h.y - my);
      if (d < bd) { bd = d; best = h; }
    }
    if (!best) { rrgTip.classList.remove('show'); hover = null; return; }
    hover = best;
    const it = best.item;
    // 字段来自 Google Sheet 的 CSV（远端内容）：一律按文本插入，绝不拼 innerHTML
    const strong = document.createElement('b');
    strong.textContent = String(it.ticker == null ? '' : it.ticker);
    const quad = (QUAD[it.quadrant] || {}).label || '';
    rrgTip.replaceChildren(
      strong,
      document.createTextNode(` ${it.cn || it.name || ''}`),
      document.createElement('br'),
      document.createTextNode(`流向 ${n0(it.flowScore)} · 预测 ${n0(it.forecastScore)}`),
      document.createElement('br'),
      document.createTextNode(`20R ${n0(it.r20)} / 60R ${n0(it.r60)} · ${quad}`),
    );
    rrgTip.style.left = `${Math.min(best.x + 14, rrgWrap.clientWidth - 190)}px`;
    rrgTip.style.top = `${Math.max(6, best.y - 10)}px`;
    rrgTip.classList.add('show');
  });
  rrgCanvas.addEventListener('mouseleave', () => { rrgTip.classList.remove('show'); hover = null; });

  new ResizeObserver(() => { if (isOpen()) drawRRG(); }).observe(rrgWrap);

  /* -------------------------------------------------------------- 数据 */

  async function loadSnapshot() {
    const res = await fetch('./data/market-memo.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`快照缺失 (${res.status})`);
    const snap = await res.json();
    return analyze(modelFromSnapshot(snap));
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    btnRefresh.classList.add('busy');
    btnRefresh.textContent = '拉取中…';
    try {
      const fresh = analyze(await fetchSheets());
      data = fresh;
      toast(`已更新 ${fresh.items.length} 只标的 · ${fresh.updated}`);
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      // docs.google.com 在国内被墙是常态，别把它报成「出错」，讲清楚现在看的是内置快照
      toast(/拉取失败|host not allowed|timeout|Failed to fetch|HTTP 0|ECONN|network/i.test(msg)
        ? 'Google Sheet 国内不可达，已保留内置快照'
        : `刷新失败：${msg}`);
    } finally {
      loading = false;
      btnRefresh.classList.remove('busy');
      btnRefresh.textContent = '刷新';
      // 加密板块不来自 Sheet，要单独清缓存在前面，否则 render() 会先命中旧缓存
      clearCryptoCache();
      crypto = null;
      render();
      // 环境指标一起刷（否则只更新了表格，VIX/恐惧贪婪还是旧的）
      clearSentiCache();
      startSenti(true);
      if (tab === CRYPTO_TAB) startCrypto(true);
    }
  }

  async function ensureData() {
    if (data) return;
    try {
      data = await loadSnapshot();
    } catch (err) {
      updatedLabel.textContent = '快照缺失，请点刷新';
      toast(`资金流数据不可用：${err && err.message ? err.message : err}`);
    }
    render();
  }

  /* -------------------------------------------------------------- 渲染 */

  function render() {
    // 表格/列表要重建，之前挂着的节点会被丢掉 → mouseleave 永远不会触发，
    // 浮层会卡在那里。重建前先收起来。
    hideEtf();
    for (const b of tabBar.children) b.classList.toggle('on', b.dataset.tab === tab);

    // 加密板块和股票板块是两套 DOM，互相顶替；加密不依赖 Sheet 快照，
    // 所以要在 `if (!data)` 之前处理，否则快照缺失时会连加密也打不开。
    const isCrypto = tab === CRYPTO_TAB;
    body.style.display = isCrypto ? 'none' : '';
    cryptoBody.style.display = isCrypto ? '' : 'none';
    // 加密板块没有「按代码搜索」，搜索框留着只会让人以为能搜
    search.style.display = isCrypto ? 'none' : '';
    if (isCrypto) {
      if (!crypto && !cryptoLoading) startCrypto(false);
      updatedLabel.textContent = crypto
        ? `加密 · ${cryptoClock(crypto.at)} · 5 分钟缓存`
        : (cryptoErr ? `加密数据不可用：${cryptoErr}` : '加密数据读取中…');
      renderCrypto();
      return;
    }

    if (!data) { updatedLabel.textContent = '读取中…'; return; }
    updatedLabel.textContent = `${MEMO.credit} · ${data.updated || '—'} · ${data.items.length} 只`;
    renderRisk();
    renderVerdicts();
    renderEnv();
    renderLists();
    renderSectors();
    renderTable();
    drawRRG();
  }

  function renderRisk() {
    const r = data.risk;
    riskBox.innerHTML = '';
    riskBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: '风险偏好' }),
      el('span', { class: 'risk-mood', 'data-mood': r.mood, text: r.mood }),
    ]));

    const gauge = el('div', { class: 'risk-gauge' });
    gauge.appendChild(bindMini(el('div', { class: 'risk-num', text: n0(r.score) }), () => ({
      key: 'risk:score',
      title: '风险偏好',
      sub: '7 分量加权',
      kind: 'line',
      unit: 'pt',
      load: () => ensureRiskSeries(),
    })));
    const track = el('div', { class: 'risk-track' });
    track.appendChild(el('i', { style: `width:${r.score}%` }));
    track.appendChild(el('span', { class: 'risk-mid' }));
    gauge.appendChild(track);
    gauge.appendChild(el('div', { class: 'risk-scale' }, [
      el('span', { text: '防御' }), el('span', { text: '中性' }), el('span', { text: '进攻' }),
    ]));
    riskBox.appendChild(gauge);

    const comps = el('div', { class: 'risk-comps' });
    for (const c of r.components) {
      comps.appendChild(el('div', { class: 'rc' }, [
        bindRiskHover(el('span', { class: 'rc-l', text: c.label }), RISK_PARTS.find((p) => p.key === c.key)),
        el('div', { class: 'rc-bar' }, [
          el('i', {
            class: c.delta >= 0 ? 'pos' : 'neg',
            style: `width:${Math.min(49, Math.abs(c.delta) * 4.4 + 1.5)}%`,
          }),
        ]),
        el('span', { class: 'rc-v', text: `${c.delta >= 0 ? '+' : ''}${c.delta.toFixed(1)}` }),
      ]));
    }
    riskBox.appendChild(comps);
  }

  function renderVerdicts() {
    verdictBox.innerHTML = '';
    verdictBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: '系统判断' }),
      el('span', { class: 'card-note', text: '由相对强度 / 资金流速 / 加速度推导' }),
    ]));
    const list = el('div', { class: 'verdict-list' });
    for (const c of data.conclusions) {
      list.appendChild(el('div', { class: 'vd' }, [
        el('span', { class: 'vd-tag', text: c.tag }),
        el('span', { class: 'vd-text', text: c.text }),
      ]));
    }
    verdictBox.appendChild(list);
  }

  function renderLists() {
    listBox.innerHTML = '';
    listBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: '未来 5–20 日资金去向' }),
      el('span', { class: 'card-note', text: '加速度权重最高' }),
    ]));
    const wrap = el('div', { class: 'lists' });
    wrap.appendChild(mkList('预计流入', data.inflow.slice(0, 8), FLOW_IN));
    wrap.appendChild(mkList('预计流出', data.outflow.slice(0, 8), FLOW_OUT));
    listBox.appendChild(wrap);
  }

  function mkList(title, rows, color) {
    const box = el('div', { class: 'fl' });
    box.appendChild(el('div', { class: 'fl-head' }, [
      el('i', { style: `background:${color}` }),
      el('span', { text: title }),
    ]));
    for (const it of rows) {
      const v = it.forecastScore;
      box.appendChild(el('div', { class: 'fl-row' }, [
        bindEtfHover(el('span', { class: 'fl-tk', text: it.ticker }), it.ticker),
        bindEtfHover(el('span', { class: 'fl-nm', text: `${it.cn || it.name}` }), it.ticker),
        el('span', { class: 'fl-bar' }, [
          el('i', { style: `width:${v}%;background:${color};opacity:${0.25 + v / 140}` }),
        ]),
        el('span', { class: 'fl-sc', text: n0(v), style: `color:${color}` }),
      ]));
    }
    return box;
  }

  function renderSectors() {
    const rows = data.sectors.filter((s) => s.n >= 2).slice(0, 18);
    sectorBox.innerHTML = '';
    sectorBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: '板块资金流' }),
      el('span', { class: 'card-note', text: '均流向分（样本 ≥2 只）· 括号内为 20 日相对超额' }),
    ]));
    const grid = el('div', { class: 'sec-grid' });
    for (const s of rows) {
      const color = scoreColor(s.flow);
      grid.appendChild(el('div', { class: 'sec-row' }, [
        bindSectorHover(el('span', { class: 'sec-name', text: s.label }), s),
        el('span', { class: 'sec-bar' }, [
          el('i', { style: `width:${s.flow}%;background:${color}` }),
        ]),
        el('span', { class: 'sec-val', style: `color:${color}`, text: n0(s.flow) }),
        el('span', { class: `sec-rel ${(s.rel20 ?? 0) >= 0 ? 'pos' : 'neg'}`, text: `(${pctS(s.rel20, 1)})` }),
      ]));
    }
    sectorBox.appendChild(grid);
  }

  /* --------------------------------------------------------- 市场宽度 */

  // 配色（breadthColor / breadthTextColor）在 breadth.js 里，与副图指标共用一套

  /** 当前时间窗口：brSize 是窗口长度（交易日根数），brStart 是左端位置 */
  function brWindow() {
    const n = breadthData ? breadthData.dates.length : 0;
    if (!n) return { start: 0, end: -1, maxStart: 0, size: 0, n: 0 };
    const size = Math.max(30, Math.min(n, Math.round(brSize > 0 ? brSize : n)));
    const maxStart = Math.max(0, n - size);
    const start = brStart == null ? maxStart : clamp(Math.round(brStart), 0, maxStart);
    return {
      start, end: start + size - 1, maxStart, size, n,
    };
  }

  /** 改窗口（拖动/滚轮调用）：先夹紧再重画，顺便同步胶囊按钮的选中态 */
  function brApply(nextSize, nextStart) {
    const n = breadthData ? breadthData.dates.length : 0;
    if (!n) return;
    brSize = Math.max(30, Math.min(n, Math.round(nextSize)));
    brStart = clamp(Math.round(nextStart), 0, Math.max(0, n - brSize));
    drawBreadth();
    if (brSpanEl) brSpanEl.textContent = brSpanText();
    syncBrChips();
  }

  function syncBrChips() {
    const seg = breadthBox.querySelector('.br-seg');
    if (!seg) return;
    const w = brWindow();
    [...seg.children].forEach((btn, i) => {
      const days = BR_PRESETS[i][1];
      const on = days === 0
        ? w.size >= w.n
        : Math.abs(w.size - days) <= Math.max(8, days * 0.08);
      btn.classList.toggle('on', on);
    });
  }

  const brPlotW = () => Math.max(60, (breadthCanvas.clientWidth || 900) - 58 - 46);

  /* 宽度条交互：拖整条 / 横滑 = 平移；滚轮上下 = 缩放（锚在光标所在的日期） */
  let brDrag = null;

  breadthCanvas.addEventListener('pointerdown', (e) => {
    if (!breadthData || !breadthCanvas.isConnected) return;
    const w = brWindow();
    if (w.maxStart <= 0) return;      // 已经显示全部历史，没有可滚的余量
    brDrag = { x: e.clientX, start: w.start, size: w.size };
    breadthCanvas.classList.add('dragging');
    try { breadthCanvas.setPointerCapture(e.pointerId); } catch { /* 老版本没有就算了 */ }
  });

  breadthCanvas.addEventListener('pointermove', (e) => {
    if (!brDrag) return;
    const perPx = brDrag.size / brPlotW();
    // 往右拖 = 看更早的数据
    brApply(brDrag.size, brDrag.start - (e.clientX - brDrag.x) * perPx);
  });

  const brEndDrag = (e) => {
    if (!brDrag) return;
    brDrag = null;
    breadthCanvas.classList.remove('dragging');
    try { breadthCanvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  breadthCanvas.addEventListener('pointerup', brEndDrag);
  breadthCanvas.addEventListener('pointercancel', brEndDrag);

  breadthCanvas.addEventListener('wheel', (e) => {
    if (!breadthData) return;
    e.preventDefault();               // 别让整页跟着滚
    const w = brWindow();
    const plotW = brPlotW();
    const mul = e.deltaMode === 1 ? 16 : 1;   // 按「行」滚动的设备换算成像素
    const dx = e.deltaX * mul;
    const dy = e.deltaY * mul;
    // 妙控鼠标左右滑 = 平移
    if (Math.abs(dx) > Math.abs(dy)) {
      brApply(w.size, w.start + dx * (w.size / plotW));
      return;
    }
    // 上下滚 = 缩放，光标下的日期保持不动
    const frac = clamp((e.offsetX - 58) / plotW, 0, 1);
    const anchor = w.start + frac * w.size;
    const next = clamp(w.size * Math.exp(dy * 0.0012), 30, w.n);
    brApply(next, anchor - frac * next);
  }, { passive: false });

  const brFmt = (t) => new Date(t * 1000).toISOString().slice(0, 10).replace(/-/g, '/');

  /** 当前窗口的起止日期文案（滑块拖动时实时更新） */
  function brSpanText() {
    if (!breadthData || !breadthData.dates.length) return '';
    const w = brWindow();
    if (!w.n) return '';
    return `${brFmt(breadthData.dates[w.start])} → ${brFmt(breadthData.dates[w.end])}`;
  }

  function drawBreadth() {
    if (!breadthData || !breadthCanvas.isConnected) return;
    const cv = breadthCanvas;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(320, cv.clientWidth || 900);
    const H = 264;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.height = `${H}px`;
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, H);

    const cs = getComputedStyle(document.body);
    const mutedC = cs.getPropertyValue('--muted').trim() || '#7a828f';
    const textC = cs.getPropertyValue('--text').trim() || '#131722';

    const LEFT = 58;      // 左侧板块代码
    const RIGHT = 46;     // 右侧最新值
    const TOP = 4;
    const BOT = 15;       // 底部日期
    const plotW = Math.max(60, w - LEFT - RIGHT);
    const n = breadthData.dates.length;
    if (!n) return;
    const win = brWindow();
    brView = win;
    const { start, end, size } = win;

    // 第一行是总分（0~1100，颜色按 /11 映射到 0~100），往下是 11 个板块
    const rows = [
      { label: 'TOTAL', values: breadthData.total.map((v) => v / 11) },
      ...SECTORS.map((s, i) => ({ label: s.short, cn: s.cn, values: breadthData.series[i] })),
    ];
    const totalRowH = 28;
    const rowH = (H - TOP - BOT - totalRowH) / SECTORS.length;

    // 窗口内按像素列压缩（3 年窗口基本 1 列 ≈ 1 天，不会出现麻点）
    const cols = Math.max(1, Math.min(size, Math.floor(plotW)));
    const colIdx = (k) => (cols === size
      ? start + k
      : start + Math.min(size - 1, Math.floor(((k + 1) * size) / cols) - 1));
    const bw = plotW / cols;

    g.textBaseline = 'middle';
    for (let r = 0; r < rows.length; r += 1) {
      const y = TOP + (r === 0 ? 0 : totalRowH + (r - 1) * rowH);
      const h = r === 0 ? totalRowH : rowH;
      const vals = rows[r].values;
      for (let k = 0; k < cols; k += 1) {
        const v = vals[colIdx(k)];
        if (v == null) continue;
        g.fillStyle = breadthColor(v);
        g.fillRect(LEFT + k * bw, y, bw + 0.6, h + 0.6);
      }
      // 左侧代码
      g.fillStyle = mutedC;
      g.textAlign = 'right';
      g.font = `${r === 0 ? '600 ' : ''}9.5px ui-monospace, Menlo, monospace`;
      g.fillText(rows[r].label, LEFT - 7, y + h / 2);
      // 右侧最新值：总分显示 0~1100，板块显示 0~100；
      // 颜色按原版规则（>80 亮绿 / <20 红 / 其余正常），不是简单的 50 分界
      let last = null;
      for (let i = end; i >= start; i -= 1) { if (vals[i] != null) { last = vals[i]; break; } }
      g.fillStyle = breadthTextColor(last, textC);
      g.textAlign = 'left';
      g.font = `${r === 0 ? '600 11px' : '10px'} ui-monospace, Menlo, monospace`;
      const txt = last == null ? '--' : (r === 0 ? (last * 11).toFixed(0) : last.toFixed(0));
      g.fillText(txt, LEFT + plotW + 7, y + h / 2);
    }

    // 底部日期轴：跨度大时标「年/月」，小跨度标「月/日」
    const spanY = (breadthData.dates[end] - breadthData.dates[start]) / (365 * 86400);
    const fmt = (ts) => {
      const d = new Date(ts * 1000).toISOString();
      return spanY > 2 ? `${d.slice(2, 4)}/${d.slice(5, 7)}` : d.slice(5, 10).replace('-', '/');
    };
    g.fillStyle = mutedC;
    g.font = '9px ui-monospace, Menlo, monospace';
    g.textBaseline = 'top';
    const ticks = spanY > 4 ? 5 : 3;
    for (let i = 0; i < ticks; i += 1) {
      const frac = i / (ticks - 1);
      const ts = breadthData.dates[Math.min(end, start + Math.round(frac * (end - start)))];
      g.textAlign = i === 0 ? 'left' : (i === ticks - 1 ? 'right' : 'center');
      g.fillText(fmt(ts), LEFT + plotW * frac, H - BOT + 3);
    }
  }

  /* --------------------------------------------------------- 环境指标 */

  /**
   * 一张紧凑的环境指标卡：标题 + 区间标签 + 大数字 + 区间条 + 一行说明。
   * bar: { pct: 0~1, marks: [{ pct, label }] }，没有就只显示数字。
   */
  function envCard(box, o) {
    box.innerHTML = '';
    box.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: o.title }),
      el('span', { class: 'env-tag', style: `color:${o.color}`, text: o.tag }),
    ]));

    box.appendChild(el('div', { class: 'env-val' }, [
      el('b', { style: `color:${o.color}`, text: o.value }),
      o.unit ? el('span', { class: 'env-unit', text: o.unit }) : null,
    ].filter(Boolean)));

    if (o.bar) {
      const track = el('div', { class: 'env-bar' });
      track.appendChild(el('i', {
        style: `width:${Math.max(2, Math.min(100, o.bar.pct * 100))}%;background:${o.color}`,
      }));
      for (const mk of (o.bar.marks || [])) {
        track.appendChild(el('s', { style: `left:${mk.pct * 100}%` }));
      }
      box.appendChild(track);
    }

    box.appendChild(el('div', { class: 'env-note', text: o.note }));
  }

  function renderEnv() {
    if (sentiErr && !senti) {
      for (const box of [envVix, envFng, envAhr]) {
        box.innerHTML = '';
        box.appendChild(el('div', { class: 'breadth-msg' }, [
          el('span', { text: `取数失败：${sentiErr}` }),
          el('button', { class: 'flow-btn', onclick: () => startSenti(true) }, '重试'),
        ]));
      }
      return;
    }

    const loading = !senti;
    const d = senti || {};
    // 三个指标各自取数，某个失败时只在它自己那张卡上说明原因
    const errOf = (k) => {
      const list = (senti && senti.errors) || [];
      const hit = list.find((x) => x.startsWith(k));
      return hit ? hit.replace(/^[^：]*：/, '') : '';
    };
    const missingNote = (k) => {
      const e = errOf(k);
      if (e) return `取数失败：${e}`;
      return loading ? '正在取数…' : '';
    };

    // 1) 美股波动率
    if (d.vix) {
      const z = vixZone(d.vix.value);
      const chg = d.vix.chg;
      envCard(envVix, {
        title: '美股波动率 VIX',
        tag: z.label,
        color: z.color,
        value: n1(d.vix.value),
        unit: chg == null ? '' : `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}`,
        bar: { pct: Math.min(1, d.vix.value / 40), marks: [{ pct: 0.375 }, { pct: 0.5 }, { pct: 0.7 }] },
        note: `前值 ${n1(d.vix.prev)} · 15 平静 / 20 紧张 / 30 恐慌 · ${d.vix.date ? new Date(d.vix.date * 1000).toISOString().slice(5, 10) : '—'}`,
      });
      envCfg.vix = {
        big: true,
        key: 'big:vix',
        title: '美股波动率 VIX',
        sub: '近一年',
        digits: 1,
        tone: (v) => vixZone(v).color,
        refs: [{ v: 15, t: '平静' }, { v: 20, t: '紧张' }, { v: 30, t: '恐慌' }],
        ovLabel: 'SPY / QQQ 起点=100',
        ovDigits: 0,
        overlay: [
          { sym: 'SPY', label: 'SPY', color: '#3b82f6', norm: true },
          { sym: 'QQQ', label: 'QQQ', color: '#8b5cf6', norm: true },
        ],
        load: () => sentiWindow('vix', 365),
      };
    } else {
      envCfg.vix = null;
      envCard(envVix, { title: '美股波动率 VIX', tag: errOf('VIX') ? '取数失败' : (loading ? '载入中' : '—'), color: 'var(--muted)', value: '—', note: missingNote('VIX') });
    }

    // 2) 比特币恐惧贪婪
    if (d.fng) {
      const z = fngZone(d.fng.value);
      const delta = d.fng.prev == null ? '' : `${d.fng.value - d.fng.prev >= 0 ? '+' : ''}${d.fng.value - d.fng.prev}`;
      envCard(envFng, {
        title: '比特币恐惧贪婪',
        tag: z.label,
        color: z.color,
        value: String(d.fng.value),
        unit: delta,
        bar: { pct: d.fng.value / 100, marks: [{ pct: 0.25 }, { pct: 0.45 }, { pct: 0.55 }, { pct: 0.75 }] },
        note: `0 极恐 / 100 极贪 · 前值 ${d.fng.prev == null ? '—' : d.fng.prev} · alternative.me`,
      });
      envCfg.fng = {
        big: true,
        key: 'big:fng',
        title: '比特币恐惧贪婪',
        sub: '近一年',
        digits: 0,
        tone: (v) => fngZone(v).color,
        refs: [{ v: 25, t: '恐惧' }, { v: 50, t: '中性' }, { v: 75, t: '贪婪' }],
        ovLabel: 'BTC 价格',
        ovDigits: 0,
        overlay: [
          { sym: 'BTC-USD', label: 'BTC', color: '#f59e0b', norm: false },
        ],
        load: () => sentiWindow('fng', 365),
      };
    } else {
      envCfg.fng = null;
      envCard(envFng, { title: '比特币恐惧贪婪', tag: errOf('恐惧贪婪') ? '取数失败' : (loading ? '载入中' : '—'), color: 'var(--muted)', value: '—', note: missingNote('恐惧贪婪') });
    }

    // 3) ahr999
    if (d.ahr && d.ahr.value != null) {
      const z = ahrZone(d.ahr.value);
      envCard(envAhr, {
        title: 'ahr999 九神指数',
        tag: z.label,
        color: z.color,
        value: d.ahr.value.toFixed(2),
        unit: '',
        bar: { pct: Math.min(1, d.ahr.value / 2), marks: [{ pct: 0.225 }, { pct: 0.6 }] },
        note: `BTC ${n0(d.ahr.price)} / MA200 ${n0(d.ahr.ma200)} · <0.45 抄底 / 0.45~1.2 定投 / >1.2 高估`,
      });
      envCfg.ahr = {
        big: true,
        key: 'big:ahr',
        title: 'ahr999 九神指数',
        sub: '近一年',
        digits: 2,
        tone: (v) => ahrZone(v).color,
        refs: [{ v: 0.45, t: '抄底' }, { v: 1.2, t: '高估' }],
        ovLabel: 'BTC 价格',
        ovDigits: 0,
        overlay: [
          { sym: 'BTC-USD', label: 'BTC', color: '#f59e0b', norm: false },
        ],
        load: () => sentiWindow('ahr', 365),
      };
    } else {
      envCfg.ahr = null;
      envCard(envAhr, { title: 'ahr999 九神指数', tag: errOf('ahr999') ? '取数失败' : (loading ? '载入中' : '—'), color: 'var(--muted)', value: '—', note: missingNote('ahr999') });
    }
  }

  async function startSenti(force) {
    if (sentiLoading) return;
    sentiLoading = true;
    sentiErr = '';
    renderEnv();
    try {
      senti = await loadSentiment({ force });
      if (senti.errors && senti.errors.length) sentiErr = senti.errors.join('；');
    } catch (e) {
      sentiErr = (e && e.message) || String(e);
    }
    sentiLoading = false;
    renderEnv();
  }

  function renderBreadth() {
    breadthBox.innerHTML = '';
    const avg = breadthData && breadthData.total.length
      ? breadthData.total[breadthData.total.length - 1] / 11 : null;
    breadthBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: 'S&P 500 市场宽度' }),
      el('span', {
        class: 'card-note',
        text: breadthData
          ? `11 个 GICS 行业 · 价格相对 20 日均线的偏离 · 总分 ${n0(avg * 11)}/1100 · 平均 ${n0(avg)}/100`
          : '11 个 GICS 行业 · 价格相对 20 日均线的偏离',
      }),
    ]));

    if (breadthErr) {
      breadthBox.appendChild(el('div', { class: 'breadth-msg' }, [
        el('span', { text: `取数失败：${breadthErr}` }),
        el('button', { class: 'flow-btn', onclick: () => startBreadth(true) }, '重试'),
      ]));
      return;
    }
    if (!breadthData) {
      breadthBox.appendChild(el('div', {
        class: 'breadth-msg',
        text: breadthLoading
          ? `正在拉取 11 个行业 ETF 全历史日线… ${breadthPct}%（首次约 3 秒，之后 12 小时内走缓存）`
          : '准备中…',
      }));
      return;
    }

    breadthBox.appendChild(el('div', { class: 'breadth-wrap' }, [breadthCanvas]));

    // 时间窗口预设：1 年 / 3 年 / 全部。平时直接拖色带、滚轮缩放（见下面的 pointer/wheel）
    const seg = el('div', { class: 'br-seg' });
    for (const [label, days] of BR_PRESETS) {
      seg.appendChild(el('button', {
        class: 'br-chip',
        text: label,
        onclick: () => {
          brSize = days > 0 ? days : (breadthData ? breadthData.dates.length : days);
          brStart = null;
          renderBreadth();
        },
      }));
    }
    brSpanEl = el('span', { class: 'br-span', text: brSpanText() });
    const ctrl = el('div', { class: 'breadth-ctrl' }, [
      seg,
      el('span', { class: 'br-hint', text: '拖动/横滑看日期 · 上下滚缩放' }),
      brSpanEl,
    ]);
    breadthBox.appendChild(ctrl);
    drawBreadth();
    syncBrChips();

    const firstY = breadthData.dates.length
      ? new Date(breadthData.dates[0] * 1000).toISOString().slice(0, 4) : '';
    breadthBox.appendChild(el('div', { class: 'breadth-foot' }, [
      el('span', {
        text: `11 个行业 ETF · 数据 ${firstY}–${breadthData.updated.slice(0, 4)}`
          + ' · 口径：价格相对 20 日均线的偏离（±5% 满格，50 = 贴均线）'
          + ' · 该行业当时还没单列就留白（COM 2018 前、REI 2015 前）',
      }),
      el('button', {
        class: 'flow-btn',
        title: '重新拉取（忽略缓存）',
        onclick: () => { clearCache(); startBreadth(true); },
      }, '刷新宽度'),
    ]));
  }

  async function startBreadth(force) {
    if (breadthLoading) return;
    breadthLoading = true;
    breadthErr = '';
    breadthPct = 0;
    renderBreadth();
    try {
      breadthData = await loadBreadth({
        force,
        onProgress: (d, t) => {
          const p = Math.round((d / t) * 100);
          if (p >= breadthPct + 4 || p === 100) {
            breadthPct = p;
            const msg = breadthBox.querySelector('.breadth-msg');
            if (msg) msg.textContent = `正在拉取 S&P 500 成分股日线… ${p}%（首次约 15 秒，之后 12 小时内走缓存）`;
          }
        },
      });
    } catch (e) {
      breadthErr = (e && e.message) || String(e);
    }
    breadthLoading = false;
    renderBreadth();
  }

  function rowsForTab() {
    let rows = data.items.filter((x) => x.sheet === tab);
    if (query) {
      rows = rows.filter((x) => `${x.ticker} ${x.name} ${x.group} ${x.section}`.toLowerCase().includes(query));
    }
    const key = sortKey;
    rows.sort((a, b) => {
      const va = a[key];
      const vb = b[key];
      if (typeof va === 'string' || typeof vb === 'string') {
        return String(va).localeCompare(String(vb)) * dir;
      }
      return ((va ?? -1e9) - (vb ?? -1e9)) * dir;
    });
    return rows;
  }

  function renderTable() {
    const rows = rowsForTab();
    tableBox.innerHTML = '';
    tableBox.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: `${SHEET_LABEL[tab]}明细` }),
      el('span', { class: 'card-note', text: `${rows.length} 只 · 点表头排序` }),
    ]));

    const scroll = el('div', { class: 'tbl-scroll' });
    const table = el('table', { class: 'flow-table' });
    const thead = el('thead');
    const tr = el('tr');
    for (const c of COLUMNS) {
      const th = el('th', {
        class: c.num ? 'num' : '',
        style: `width:${c.w}px`,
        text: c.label + (sortKey === c.key ? (dir < 0 ? ' ↓' : ' ↑') : ''),
      });
      th.addEventListener('click', () => {
        if (sortKey === c.key) dir = -dir; else { sortKey = c.key; dir = -1; }
        renderTable();
      });
      tr.appendChild(th);
    }
    thead.appendChild(tr);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const it of rows) {
      const row = el('tr');
      for (const c of COLUMNS) {
        const v = it[c.key];
        let text = '';
        let style = '';
        let cls = c.num ? 'num' : '';
        if (c.key === 'ticker') text = it.ticker;
        else if (c.key === 'cn') {
          text = it.cn || it.name;
          cls += ' nm';
        } else if (c.key === 'groupLabel') {
          text = it.groupLabel;
          cls += ' dim';
        } else if (c.key === 'quadrant') {
          text = QUAD[it.quadrant].label;
          style = `color:${QUAD[it.quadrant].color}`;
          cls += ' quad';
        } else if (c.pct) {
          text = pctS(v);
          style = `color:${(v ?? 0) >= 0 ? 'var(--up)' : 'var(--down)'}`;
        } else if (c.score) {
          text = n0(v);
          style = `color:${scoreColor(v)};font-weight:600`;
        } else if (c.fmt) text = c.fmt(v);
        else text = v == null ? '—' : String(v);

        const td = el('td', { class: cls, text });
        if (style) td.setAttribute('style', style);
        if (c.key === 'ticker' || c.key === 'cn') bindEtfHover(td, it.ticker);
        if (c.bar && v != null) {
          const bar = el('span', { class: 'cell-bar' }, [
            el('i', { style: `width:${Math.max(2, Math.min(100, v))}%` }),
          ]);
          td.textContent = '';
          td.appendChild(bar);
          td.appendChild(el('span', { class: 'cell-num', text }));
        }
        row.appendChild(td);
      }
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    scroll.appendChild(table);
    tableBox.appendChild(scroll);
  }

  /* --------------------------------------------------------------- RRG */

  function drawRRG() {
    if (!data) return;
    const wrap = rrgWrap;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    if (W < 40 || H < 40) return;
    const dpr = window.devicePixelRatio || 1;
    rrgCanvas.width = Math.round(W * dpr);
    rrgCanvas.height = Math.round(H * dpr);
    rrgCanvas.style.width = `${W}px`;
    rrgCanvas.style.height = `${H}px`;

    const cs = getComputedStyle(document.body);
    const cText = cs.getPropertyValue('--text-2').trim() || '#4b5464';
    const cMuted = cs.getPropertyValue('--muted').trim() || '#7a828f';
    const cBorder = cs.getPropertyValue('--border').trim() || '#e3e7ef';
    const cPanel = cs.getPropertyValue('--panel').trim() || '#fbfcfe';

    const g = rrgCanvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const padL = 42;
    const padR = 12;
    const padT = 10;
    const padB = 26;
    const pw = W - padL - padR;
    const ph = H - padT - padB;

    // 当前表里 20R/60R 都齐全的标的才进图
    const pts = data.items.filter((x) => x.r20 != null && x.r60 != null && x.sheet === tab);

    // 轴范围按数据自适应，避免所有点挤在中间
    const spans = pts.map((p) => Math.max(Math.abs(p.qx), Math.abs(p.qy))).sort((a, b) => a - b);
    const p97 = spans.length ? spans[Math.floor(spans.length * 0.97)] : 50;
    const DOM = Math.max(24, Math.min(60, Math.ceil((p97 * 1.08) / 5) * 5));

    const X = (v) => padL + ((v + DOM) / (2 * DOM)) * pw;
    const Y = (v) => padT + ((DOM - v) / (2 * DOM)) * ph;

    // 象限底色
    const mid = { x: X(0), y: Y(0) };
    g.fillStyle = cPanel;
    g.fillRect(padL, padT, pw, ph);
    const tint = (x0, y0, x1, y1, color) => {
      g.fillStyle = color;
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
    };
    tint(mid.x, padT, padL + pw, mid.y, 'rgba(18,165,148,0.055)');   // 右上 领先
    tint(padL, padT, mid.x, mid.y, 'rgba(59,130,246,0.055)');        // 左上 改善
    tint(mid.x, mid.y, padL + pw, padT + ph, 'rgba(224,163,62,0.055)'); // 右下 走弱
    tint(padL, mid.y, mid.x, padT + ph, 'rgba(217,83,79,0.05)');      // 左下 落后

    // 网格
    g.strokeStyle = cBorder;
    g.globalAlpha = 0.55;
    g.lineWidth = 1;
    const step = DOM / 2;
    for (let i = -2; i <= 2; i += 1) {
      if (i === 0) continue;
      const gx = X(i * step);
      const gy = Y(i * step);
      g.beginPath(); g.moveTo(gx, padT); g.lineTo(gx, padT + ph); g.stroke();
      g.beginPath(); g.moveTo(padL, gy); g.lineTo(padL + pw, gy); g.stroke();
    }
    g.globalAlpha = 1;

    // 轴线
    g.strokeStyle = cMuted;
    g.globalAlpha = 0.7;
    g.beginPath(); g.moveTo(mid.x, padT); g.lineTo(mid.x, padT + ph); g.stroke();
    g.beginPath(); g.moveTo(padL, mid.y); g.lineTo(padL + pw, mid.y); g.stroke();
    g.globalAlpha = 1;

    // 象限标签：图缩到 420px 宽后，「改善 · 中期弱/短期转强」这种长句会压到散点上，
    // 窄的时候只留两个字（颜色说明在卡片右上角的图例里）
    const full = pw >= 500;
    g.font = `${full ? 10 : 9.5}px -apple-system, "PingFang SC", sans-serif`;
    g.fillStyle = cMuted;
    const q = (align, x, y, txt) => { g.textAlign = align; g.fillText(txt, x, y); };
    q('left', padL + 6, padT + 13, full ? '改善 · 中期弱/短期转强' : '改善');
    q('right', padL + pw - 6, padT + 13, full ? '领先 · 中期强/短期更强' : '领先');
    q('left', padL + 6, padT + ph - 6, full ? '落后 · 中期弱/短期更弱' : '落后');
    q('right', padL + pw - 6, padT + ph - 6, full ? '走弱 · 中期强/短期转弱' : '走弱');

    // 轴说明
    g.fillStyle = cMuted;
    g.textAlign = 'center';
    g.font = '10px -apple-system, "PingFang SC", sans-serif';
    g.fillText('60R 强度（中期）→', padL + pw / 2, H - 7);
    g.save();
    g.translate(11, padT + ph / 2);
    g.rotate(-Math.PI / 2);
    g.fillText('20R − 60R 动能 →', 0, 0);
    g.restore();

    // 散点
    rrgHits = [];
    const drawn = [];
    for (const it of pts) {
      const cx = X(Math.max(-DOM, Math.min(DOM, it.qx)));
      const cy = Y(Math.max(-DOM, Math.min(DOM, it.qy)));
      const r = 2.6 + (it.flowScore / 100) * 2.6;
      const q = QUAD[it.quadrant];
      g.beginPath();
      g.arc(cx, cy, r, 0, Math.PI * 2);
      g.fillStyle = q.color;
      g.globalAlpha = hover && hover.item === it ? 1 : 0.78;
      g.fill();
      g.globalAlpha = 1;
      rrgHits.push({ x: cx, y: cy, item: it });
      drawn.push({ it, cx, cy, r });
    }

    // 标签：按流向分从高到低铺，撞车就跳过，避免糊成一团
    g.font = '9.5px -apple-system, "PingFang SC", sans-serif';
    g.textAlign = 'left';
    const placed = [];
    const labels = drawn.slice().sort((a, b) => b.it.flowScore - a.it.flowScore);
    for (const d of labels) {
      const tx = d.cx + d.r + 2.5;
      const ty = d.cy + 3;
      const w = g.measureText(d.it.ticker).width;
      const box = { x: tx - 1.5, y: ty - 9, w: w + 3, h: 12 };
      const hit = placed.some((p) => !(box.x + box.w < p.x || box.x > p.x + p.w
        || box.y + box.h < p.y || box.y > p.y + p.h));
      if (hit) continue;
      placed.push(box);
      g.fillStyle = cText;
      g.fillText(d.it.ticker, tx, ty);
      if (placed.length >= 14) break;
    }
  }

  /* -------------------------------------------------------------- 开关 */

  /* ------------------------------------------------------------ 加密板块 */

  const usdFmt = (v) => {
    if (v == null || Number.isNaN(v)) return '—';
    const a = Math.abs(v);
    const sign = v < 0 ? '-' : '';
    if (a >= 1e9) return `${sign}$${(a / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(1)}M`;
    if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(0)}K`;
    return `${sign}$${a.toFixed(0)}`;
  };
  const flowColor = (v) => (v == null || Number.isNaN(v) ? 'var(--muted)' : (v >= 0 ? FLOW_IN : FLOW_OUT));
  const cryptoClock = (ts) => {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  async function startCrypto(force) {
    if (cryptoLoading) return;
    cryptoLoading = true;
    cryptoErr = '';
    try {
      crypto = await loadCrypto({ force });
    } catch (err) {
      cryptoErr = err && err.message ? err.message : String(err);
    } finally {
      cryptoLoading = false;
      if (tab === CRYPTO_TAB) render();
    }
  }

  /** 小卡：标题 + 右上角口径说明 */
  function cryptoCard(title, note) {
    const box = el('section', { class: 'flow-card' });
    box.appendChild(el('div', { class: 'card-head' }, [
      el('h3', { text: title }),
      el('span', { class: 'card-note', text: note || '' }),
    ]));
    return box;
  }

  function kv(coinLabel, valueNode, subNode) {
    const row = el('div', { class: 'crypto-kv' });
    row.appendChild(el('span', { class: 'crypto-k', text: coinLabel }));
    const mid = el('span', { class: 'crypto-v' });
    if (valueNode) mid.appendChild(valueNode);
    row.appendChild(mid);
    if (subNode) row.appendChild(subNode);
    return row;
  }

  function renderCrypto() {
    cryptoBody.innerHTML = '';
    if (!crypto) {
      const box = cryptoCard('加密货币');
      box.appendChild(el('div', { class: 'crypto-msg', text: cryptoErr || '读取中…' }));
      cryptoBody.appendChild(box);
      return;
    }

    /* 1. 合约持仓 */
    const oiBox = cryptoCard('合约持仓', '币安合约 · USDT 名义');
    for (const c of crypto.coins) {
      const r = c.oi;
      if (!r || !r.ok) {
        oiBox.appendChild(kv(c.coin, el('span', { class: 'crypto-na', text: '不可用' })));
        continue;
      }
      oiBox.appendChild(kv(
        c.coin,
        el('span', { class: 'crypto-num', text: usdFmt(r.v.now) }),
        el('span', { class: 'crypto-d', style: `color:${flowColor(r.v.chg24h)}`, text: `24h ${pctS(r.v.chg24h)}` }),
      ));
      oiBox.appendChild(el('div', {
        class: 'crypto-sub',
        text: `1h ${pctS(r.v.chg1h)}`,
      }));
    }

    /* 2. 资金费率 */
    const fBox = cryptoCard('资金费率', '币安合约 · 按实际结算间隔年化');
    for (const c of crypto.coins) {
      const r = c.funding;
      if (!r || !r.ok) {
        fBox.appendChild(kv(c.coin, el('span', { class: 'crypto-na', text: '不可用' })));
        continue;
      }
      const f = r.v;
      fBox.appendChild(kv(
        c.coin,
        el('span', {
          class: 'crypto-num',
          style: `color:${flowColor(f.ann)}`,
          text: pctS(f.ann),
        }),
        el('span', { class: 'crypto-d', text: `${f.intervalHours || 8}h 结算` }),
      ));
      if (f.nextSettle) {
        const left = Math.max(0, f.nextSettle - Date.now());
        const h = Math.floor(left / 3600000);
        const m = Math.floor((left % 3600000) / 60000);
        fBox.appendChild(el('div', { class: 'crypto-sub', text: `下次结算 ${h}h${String(m).padStart(2, '0')}m 后` }));
      }
    }

    /* 3. 爆仓（单币 · 全交易所口径，见 cryptoflow.js::fetchLiq 的说明） */
    const lBox = cryptoCard('爆仓', '全交易所 · 近 24h 多空拆分');
    for (const c of crypto.coins) {
      const r = c.liq;
      if (!r || !r.ok) {
        lBox.appendChild(kv(c.coin, el('span', { class: 'crypto-na', text: '不可用' })));
        continue;
      }
      const v = r.v;
      const total = Number.isFinite(v.totalUsd) && v.totalUsd > 0 ? v.totalUsd : v.longUsd + v.shortUsd;
      const longPct = total > 0 ? (v.longUsd / total) * 100 : 0;
      lBox.appendChild(kv(c.coin, el('span', { class: 'crypto-num', text: usdFmt(total) })));
      const bar = el('div', { class: 'crypto-bar' });
      // 多单被强平 = 价格跌 → 绿；空单被强平 = 价格涨 → 红（跟站内涨跌色一致）
      bar.appendChild(el('i', { style: `width:${longPct.toFixed(1)}%;background:${FLOW_IN}` }));
      bar.appendChild(el('i', { style: `width:${(100 - longPct).toFixed(1)}%;background:${FLOW_OUT}` }));
      lBox.appendChild(bar);
      lBox.appendChild(el('div', {
        class: 'crypto-sub',
        text: `多单 ${usdFmt(v.longUsd)} · 空单 ${usdFmt(v.shortUsd)} · 覆盖 ${v.spanHours.toFixed(0)}h`,
      }));
    }

    cryptoBody.appendChild(el('div', { class: 'crypto-row' }, [oiBox, fBox, lBox]));

    /* 4. BTC 现货 ETF：一级市场净申赎 */
    const btcBox = cryptoCard('BTC 现货 ETF', '净申赎 · 按 BTC 持仓变化折算美元');
    const b = crypto.etfBtc;
    if (!b || !b.ok) {
      btcBox.appendChild(el('div', { class: 'crypto-msg', text: `数据不可用：${(b && b.err) || '未知'}` }));
    } else {
      const d = b.v;
      const unsettled = !d.total1d;
      btcBox.appendChild(el('div', { class: 'crypto-hero' }, [
        el('span', { class: 'crypto-hero-k', text: unsettled ? '近 7 日净流入' : '当日净流入' }),
        el('span', {
          class: 'crypto-hero-v',
          style: `color:${flowColor(unsettled ? d.total7d : d.total1d)}`,
          text: usdFmt(unsettled ? d.total7d : d.total1d),
        }),
        el('span', { class: 'crypto-hero-n', text: `7日 ${usdFmt(d.total7d)} · 30日 ${usdFmt(d.total30d)} · 总持仓 ${usdFmt(d.totalHolding)}` }),
      ]));
      // 美股没收盘时 bitbo 的 flow_1d 全是 0，整列 $0 看着像坏了 → 干脆不显示这列
      const defs = [
        ['代码', (r) => cell(r.symbol)],
        ['发行商', (r) => cell(r.name)],
        ['持仓', (r) => cell(usdFmt(r.holdingUsd), null)],
        ...(unsettled ? [] : [['1D', (r) => cell(usdFmt(r.flow1d), r.flow1d)]]),
        ['7D', (r) => cell(usdFmt(r.flow7d), r.flow7d)],
        ['30D', (r) => cell(usdFmt(r.flow30d), r.flow30d)],
        ['90D', (r) => cell(usdFmt(r.flow90d), r.flow90d)],
      ];
      const tot = {
        symbol: '合计',
        name: '',
        holdingUsd: d.totalHolding,
        flow1d: d.total1d,
        flow7d: d.total7d,
        flow30d: d.total30d,
        flow90d: d.total90d,
      };
      btcBox.appendChild(etfTable(
        defs.map((x) => x[0]),
        d.rows.map((r) => defs.map(([, f]) => f(r))),
        defs.map(([, f]) => f(tot)),
      ));
      if (unsettled) {
        btcBox.appendChild(el('div', { class: 'crypto-warn', text: '美股未收盘，当日净申赎尚未结算（显示为 0）' }));
      }
    }
    cryptoBody.appendChild(btcBox);

    /* 5. ETH 现货 ETF：二级市场主力资金流 */
    const ethBox = cryptoCard('ETH 现货 ETF', '二级市场主力净流入（口径与上方不同）');
    const e = crypto.etfEth;
    if (!e || !e.ok) {
      ethBox.appendChild(el('div', { class: 'crypto-msg', text: `数据不可用：${(e && e.err) || '未知'}（东财美股资金流）` }));
    } else {
      const d = e.v;
      ethBox.appendChild(el('div', { class: 'crypto-hero' }, [
        el('span', { class: 'crypto-hero-k', text: `最近交易日 ${d.rows[0].date}` }),
        el('span', { class: 'crypto-hero-v', style: `color:${flowColor(d.total1d)}`, text: usdFmt(d.total1d) }),
        el('span', { class: 'crypto-hero-n', text: `5日 ${usdFmt(d.total5d)} · 20日 ${usdFmt(d.total20d)}` }),
      ]));
      ethBox.appendChild(etfTable(
        ['代码', '发行商', '当日', '5日', '20日'],
        d.rows.map((r) => [
          cell(r.symbol), cell(r.name),
          cell(usdFmt(r.flow1d), r.flow1d), cell(usdFmt(r.flow5d), r.flow5d),
          cell(usdFmt(r.flow20d), r.flow20d),
        ]),
        [
          cell('合计'), cell(''),
          cell(usdFmt(d.total1d), d.total1d), cell(usdFmt(d.total5d), d.total5d),
          cell(usdFmt(d.total20d), d.total20d),
        ],
      ));
      if (d.days && d.days < 20) {
        ethBox.appendChild(el('div', {
          class: 'crypto-warn',
          text: `东财美股资金流只回了 ${d.days} 个交易日，凑不满 5/20 日的显示为 —`,
        }));
      }
    }
    cryptoBody.appendChild(ethBox);
  }

  /**
   * ETF 表。单元格写成 { t: 显示文本, v: 用于上色的原始数值 }，
   * 靠 v 的正负上色，而不是去解析已经格式化过的字符串。
   */
  function etfTable(head, rows, totalRow) {
    const wrap = el('div', { class: 'crypto-tbl-wrap' });
    const table = el('table', { class: 'flow-table crypto-tbl' });
    const htr = el('tr');
    head.forEach((h, i) => htr.appendChild(el('th', { class: i >= 2 ? 'num' : '', text: h })));
    const thead = el('thead');
    thead.appendChild(htr);
    table.appendChild(thead);

    const mkRow = (cells, isTotal) => {
      const tr = el('tr', isTotal ? { class: 'crypto-total' } : undefined);
      cells.forEach((cell, i) => {
        const td = el('td', { class: i >= 2 ? 'num' : (i === 1 ? 'dim' : '') });
        td.textContent = cell.t;
        if (cell.v != null && Number.isFinite(cell.v) && cell.v !== 0) {
          td.style.color = cell.v > 0 ? FLOW_IN : FLOW_OUT;
        }
        tr.appendChild(td);
      });
      return tr;
    };

    const tbody = el('tbody');
    for (const r of rows) tbody.appendChild(mkRow(r, false));
    if (totalRow) tbody.appendChild(mkRow(totalRow, true));
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  /** 单元格：显示文本 + 上色用的原始值 */
  const cell = (t, v) => ({ t, v });

  function isOpen() { return root.classList.contains('show'); }

  function open() {
    root.classList.add('show');
    ensureData();
    // 市场宽度：有缓存就立刻画，没缓存才去拉（首次约 15 秒）
    renderBreadth();
    if (!breadthData && !breadthLoading) startBreadth(false);
    // 环境指标：有 10 分钟缓存就直接画，否则后台拉（约 1 秒）
    renderEnv();
    if (!senti && !sentiLoading) startSenti(false);
    ensureSentiSeries();   // 后台预取（有 6 小时缓存），悬停时秒出
    requestAnimationFrame(() => { drawRRG(); drawBreadth(); });
  }

  window.addEventListener('resize', () => {
    if (!isOpen()) return;
    drawBreadth();
  });


  function close() {
    root.classList.remove('show');
    rrgTip.classList.remove('show');
  }

  return {
    root,
    open,
    close,
    isOpen,
    refresh,
    render,
    getData: () => data,
    setData: (model) => { data = analyze(model); render(); },
    setTab: (name) => {
      if (MEMO.sheets.includes(name) || name === CRYPTO_TAB) { tab = name; render(); }
    },
    drawRRG,
  };
}
