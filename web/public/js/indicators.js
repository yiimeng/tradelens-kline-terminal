/* 技术指标：纯函数实现 + 指标注册表
 *
 * 所有序列都与 bars 等长，前导无效值用 null 占位，方便按索引直接绘制。
 * 公式对齐 TradingView 内置指标的默认口径（EMA/RMA 用 SMA 播种、标准差用总体口径）。
 */

import { SERIES_COLORS, clamp, fmtPrice } from './util.js';
import { SECTORS, liveBreadth, alignToBars, breadthColor } from './breadth.js';
import { liveSeries } from './sentiment.js';
import { liveCompare } from './compares.js';
import {
  cachedSwings, fvg as smcFvg, bosChoch as smcBosChoch, orderBlocks as smcOrderBlocks,
  liquidity as smcLiquidity, previousHighLow as smcPrevHL, sessions as smcSessions,
  retracements as smcRetracements, SMC_SESSIONS, SMC_TIMEFRAMES,
} from './smc.js';

const nn = (v) => v !== null && v !== undefined && Number.isFinite(v);

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  // n < 1 时滑动窗口退化成「加入即减去自己」，会算出 0/0 = NaN 污染整条线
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
    } else {
      prev = v * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

export function rma(values, n) {
  const out = new Array(values.length).fill(null);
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
    } else {
      prev = (prev * (n - 1) + v) / n;
      out[i] = prev;
    }
  }
  return out;
}

export function stdev(values, n) {
  const out = new Array(values.length).fill(null);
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

const closes = (bars) => bars.map((b) => b.c);

function bollinger(bars, length, mult) {
  const c = closes(bars);
  const mid = sma(c, length);
  const sd = stdev(c, length);
  const upper = mid.map((m, i) => (nn(m) && nn(sd[i]) ? m + mult * sd[i] : null));
  const lower = mid.map((m, i) => (nn(m) && nn(sd[i]) ? m - mult * sd[i] : null));
  return { mid, upper, lower };
}

function macdSeries(bars, fast, slow, signal) {
  const c = closes(bars);
  const f = ema(c, fast);
  const s = ema(c, slow);
  const line = c.map((_, i) => (nn(f[i]) && nn(s[i]) ? f[i] - s[i] : null));
  const sig = ema(line, signal);
  const hist = line.map((v, i) => (nn(v) && nn(sig[i]) ? v - sig[i] : null));
  return { line, sig, hist };
}

function rsiSeries(bars, n) {
  const c = closes(bars);
  const out = new Array(c.length).fill(null);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < c.length; i += 1) {
    // 脏收盘价不能让 NaN 进入平滑状态，否则后面所有 RSI 都会永久失效。
    if (!nn(c[i]) || !nn(c[i - 1])) continue;
    const ch = c[i] - c[i - 1];
    const up = Math.max(ch, 0);
    const dn = Math.max(-ch, 0);
    if (i <= n) {
      gain += up;
      loss += dn;
      if (i === n) {
        gain /= n;
        loss /= n;
        out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
      }
    } else {
      gain = (gain * (n - 1) + up) / n;
      loss = (loss * (n - 1) + dn) / n;
      out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
  }
  return out;
}

function kdjSeries(bars, length, m1, m2) {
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
    pk = ((m1 - 1) * pk + rsv) / m1;
    pd = ((m2 - 1) * pd + pk) / m2;
    k[i] = pk;
    d[i] = pd;
    j[i] = 3 * pk - 2 * pd;
  }
  return { k, d, j };
}

function atrSeries(bars, n) {
  const tr = bars.map((b, i) => {
    if (i === 0) return b.h - b.l;
    const pc = bars[i - 1].c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  return rma(tr, n);
}

/* ------------------------------------------------------------------ 注册表 */

// type: 'number'（默认）| 'select'（options 为 [值, 文案] 数组，值仍是数字）
const P = (key, label, def, min, max, step, type = 'number', options = null) => ({
  key, label, def, min, max, step, type, options,
});

/* ------------------------------------------- SMC（ICT 聪明钱）指标的共用几何转换 */
/* 移植自 joshyattridge/smart-money-concepts v0.0.27；算法见 smc.js。
 * 这 8 个指标不是「逐根数值」，而是「事件 → 几何图形」：zones 画价格区间盒子、
 * levels 画结构水平线、points/labels 画极点、vbands 画时段底色、gaps 画前高前低。
 * 默认值说明：原库 swing_length 默认 50（需至少 150 根 K 线才出第一个极点），
 * 终端常见视口 300~1000 根，这里默认 10 更实用；参数面板可调回 50 复现原库口径。 */
/* 方向色不在指标层写死：渲染层按 item.dir 取 chart.colors（跟随用户选的
 * 涨红跌绿 / 涨绿跌红）。否则 cn 默认配色下「看涨绿盒子」会和「绿色下跌 K 线」
 * 反着来，读图会误判。高/低点不表达多空，用中性色区分。 */
const SMC_H_COLOR = '#f9a825';
const SMC_L_COLOR = '#7F77DD';
const SMC_SWING = 10;
const SMC_LIMIT = 40;
/** 只保留最近 N 个事件：长历史上 FVG / OB 会产出上百个盒子，全画会糊成一片 */
const smcLimit = (arr, limit) => arr.slice(-Math.max(1, Math.round(limit)));
/** 右端点：有缓解/扫过/突破点就停在那里，否则延伸到最新一根的右边缘 */
const smcI2 = (bars, i) => (i == null || !Number.isFinite(i)
  ? bars.length - 1 + 0.5
  : Math.min(bars.length - 1, Math.max(0, i)));

/** 外部日频序列对齐到 K 线（VIX / 恐惧贪婪 / ahr999 用）；没数据先给一条空线 */
function externalSeries(bars, key, label, color) {
  const s = liveSeries();
  const rows = s && s[key];
  if (!rows || !rows.length) {
    // 分清「还没拉回来」和「源确实挂了」：后者多半是网络到不了境外站，
    // 图例上写「等待数据」会让人以为在转圈，写「源不可达」才知道该查网络。
    // 用 label 的第一段匹配（label 可能带后缀，如「VIX 期货」而 errors 里是「VIX：…」）
    const tag = String(label).split(' ')[0];
    const failed = s && Array.isArray(s.errors) && s.errors.some((e) => String(e).startsWith(tag));
    return [{
      type: 'line',
      label: failed ? `${label} 源不可达` : '等待数据',
      values: bars.map(() => null),
    }];
  }
  return [{
    type: 'line',
    label,
    values: alignToBars(bars, rows.map((r) => r[0]), rows.map((r) => r[1])),
    color,
    width: 1.6,
  }];
}

export const INDICATORS = {
  MA: {
    name: 'MA 简单移动平均',
    group: '主图',
    pane: 'main',
    params: [P('length', '周期', 20, 1, 500, 1)],
    label: (p) => `MA(${p.length})`,
    compute: (bars, p) => [{
      type: 'line', label: `MA(${p.length})`, values: sma(closes(bars), p.length),
    }],
  },
  EMA: {
    name: 'EMA 指数移动平均',
    group: '主图',
    pane: 'main',
    params: [P('length', '周期', 50, 1, 500, 1)],
    label: (p) => `EMA(${p.length})`,
    compute: (bars, p) => [{
      type: 'line', label: `EMA(${p.length})`, values: ema(closes(bars), p.length),
    }],
  },
  BOLL: {
    name: 'BOLL 布林带',
    group: '主图',
    pane: 'main',
    params: [P('length', '周期', 20, 2, 200, 1), P('mult', '倍数', 2, 0.5, 5, 0.1)],
    label: (p) => `BOLL(${p.length},${p.mult})`,
    compute: (bars, p) => {
      const { mid, upper, lower } = bollinger(bars, p.length, p.mult);
      return [
        { type: 'line', label: 'UP', values: upper, dash: [4, 3] },
        { type: 'line', label: 'MID', values: mid },
        { type: 'line', label: 'DN', values: lower, dash: [4, 3] },
        { type: 'band', label: 'BAND', upper, lower, alpha: 0.06 },
      ];
    },
  },
  VWAP: {
    name: 'VWAP 成交量加权均价',
    group: '主图',
    pane: 'main',
    params: [],
    label: () => 'VWAP',
    compute: (bars) => {
      let pv = 0;
      let vv = 0;
      const out = bars.map((b) => {
        const tp = (b.h + b.l + b.c) / 3;
        pv += tp * b.v;
        vv += b.v;
        return vv > 0 ? pv / vv : null;
      });
      return [{ type: 'line', label: 'VWAP', values: out, dash: [2, 2] }];
    },
  },
  /* 可视区间成交量分布（VRVP）—— 对应 TradingView「EM Visible Range Volume Profile」。
   * 不是逐根序列，而是画在价格轴上的横向柱状图（由 chart.js 的 _drawVolumeProfile
   * 在渲染时按可见区间现算），所以这里只返回一个 profile 描述。
   *
   * 参数：网格 rows=120(50..250, 5)，宽度 width=70(30..100, 5)（占可见区百分比），
   * 买卖分色 delta、POC/价值区 poc、报价币计量 quote、对数刻度 log、HTF 及隔离 ISO，
   * 以及分色时的对齐 align（0=靠左 / 1=居中）。 */
  VRVP: {
    name: 'VRVP 可视区间量分布',
    group: '主图',
    pane: 'main',
    params: [
      P('rows', '格数', 120, 50, 250, 5),
      P('width', '宽度', 70, 30, 100, 5),
      P('delta', '买卖分色', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('poc', 'POC/价值区', 1, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('quote', '报价币计量', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('log', '对数刻度', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('htf', 'HTF', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('htfTf', 'HTF周期', 0, 0, 7, 1, 'select', [[0, 'Auto'], [1, '15m'], [2, '30m'], [3, '1h'], [4, '4h'], [5, '1D'], [6, '1W'], [7, '1M']]),
      P('htfIso', 'HTF隔离', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      // 对齐只影响「买卖分色」的画法：靠左=每行从绘图区左缘起向右连成两段（卖蓝→买绿）；
      // 居中=以 widthPx/2 为轴左右镜像（买绿向右、卖蓝向左）。默认靠左。
      P('align', '对齐', 0, 0, 1, 1, 'select', [[0, '靠左'], [1, '居中']]),
    ],
    label: (p) => `VRVP(${p.rows})`,
    compute: (bars, p) => [{ type: 'profile', label: `VRVP(${p.rows})`, params: { ...p } }],
  },
  /* ᴇᴍ CHN-RMA：周期为「中心六边形数」的一组 RMA（7,19,37,61,91,127,217,331,397）。 */
  CHNRMA: {
    name: 'CHN-RMA 六边形均线组',
    group: '主图',
    pane: 'main',
    params: [],
    label: () => 'CHN-RMA',
    compute: (bars) => {
      const hlc3 = bars.map((b) => (b.h + b.l + b.c) / 3);
      const periods = [7, 19, 37, 61, 91, 127, 217, 331, 397];
      return periods.map((n) => ({ type: 'line', label: `RMA${n}`, values: rma(hlc3, n), width: 1 }));
    },
  },
  /* TWO（yiimeng, TV v4）—— 双均线 + 抵扣价体系 + K 线三色。
   * 已移植：SMA(20/60/120, 实线) 与 EMA(20/60/120, 虚线)、K 线三色（强多青/强空深/中性银）、
   *        抵扣价竖线（0/20/60/120，与 K 线同宽、透明度可调）、抵扣价竖移对比点、抵扣价价格标签、
   *        缺口探测（未回补的跳空，上下边界虚线）、推演周期底色（当前抵扣价 + moveTime 后的推演位）。
   * 未移植：原作 ⚠ 警告图标（需要数据源元信息，我们拿不到 volumetype）。 */
  TWO: {
    name: 'TWO 双均线抵扣价体系',
    group: '主图',
    pane: 'main',
    params: [
      P('moveLabel', '抵扣价前移', 0, 0, 40, 5),
      P('useSma', 'SMA均线', 1, 0, 1, 1, 'select', [[1, '开启'], [0, '关闭']]),
      P('useEma', 'EMA均线', 1, 0, 1, 1, 'select', [[1, '开启'], [0, '关闭']]),
      P('colorBars', 'K线变色', 1, 0, 1, 1, 'select', [[1, '开启'], [0, '关闭']]),
      P('yellowDot', '抵扣价竖线', 1, 0, 1, 1, 'select', [[1, '开启'], [0, '关闭']]),
      P('vlineAlpha', '竖线透明度%', 30, 0, 100, 5),
      P('verticalRef', '平移指示', 1, 0, 1, 1, 'select', [[1, '开启'], [0, '关闭']]),
      P('showPrice', '抵扣价显示', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('showGaps', '缺口探测', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('showTbg', '推演周期底色', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('moveTime', '推演周期', 10, 3, 39, 1),
    ],
    label: (p) => `TWO${p.moveLabel ? `(前移${p.moveLabel})` : ''}`,
    compute: (bars, p) => {
      const closes = bars.map((b) => b.c);
      const DARK = '#4a5160'; // 原作是 color.black，这里用中性深色，深浅主题都看得见
      const RED = '#e5484d';
      const BLUE = '#2962ff';
      const out = [];

      if (p.useSma) {
        // SMA：实线。只给这三条单独降透明度，DARK/RED/BLUE 是 EMA、抵扣价竖线、
        // 平移指示点共用的常量，改常量会把整套标注一起改掉。
        out.push({ type: 'line', label: 'SMA20', values: sma(closes, 20), color: DARK, width: 1, alpha: 0.55 });
        out.push({ type: 'line', label: 'SMA60', values: sma(closes, 60), color: RED, width: 1, alpha: 0.55 });
        out.push({ type: 'line', label: 'SMA120', values: sma(closes, 120), color: BLUE, width: 1, alpha: 0.55 });
      }
      const e20 = ema(closes, 20);
      const e60 = ema(closes, 60);
      const e120 = ema(closes, 120);
      if (p.useEma) {
        // EMA：虚线。与 SMA 用同一档透明度，虚线本身断续、不加浓，
        // 避免上一轮 SMA 调淡后虚线反而成了最抢眼的一组
        out.push({ type: 'line', label: 'EMA20', values: e20, color: DARK, width: 1.2, dash: [4, 3], alpha: 0.55 });
        out.push({ type: 'line', label: 'EMA60', values: e60, color: RED, width: 1.2, dash: [4, 3], alpha: 0.55 });
        out.push({ type: 'line', label: 'EMA120', values: e120, color: BLUE, width: 1.2, dash: [4, 3], alpha: 0.55 });
      }

      // K 线三色：强多=青、强空=深、其余=银（原作 ConGray 写法恒真，这里按「都不满足」处理）
      if (p.colorBars) {
        const s20 = sma(closes, 20);
        const colors = bars.map((b, i) => {
          if (i < 20 || !Number.isFinite(e20[i]) || !Number.isFinite(s20[i])) return null;
          const c = b.c;
          const aqua = c > e20[i] && c > s20[i] && c > closes[i - 20];
          const dark = c < e20[i] && c < s20[i] && c < closes[i - 20];
          if (aqua) return '#00c9b7';
          if (dark) return '#20242c';
          return '#b6bcc8';
        });
        out.push({ type: 'barcolor', label: 'BAR', colors });
      }

      // 抵扣价相关都以「最后一根 - moveLabel」为基准
      const last = bars.length - 1;
      const ml = Math.round(p.moveLabel) || 0;
      if (last >= 0) {
        const baseIdx = last - ml;
        if (p.yellowDot) {
          // 抵扣价 0/20/60/120 全部画成半透明竖线（0 用黄色，20/60/120 与对应均线同色）
          const lines = [];
          const lc = { 0: '#ffcc00', 20: DARK, 60: RED, 120: BLUE };
          for (const back of [0, 20, 60, 120]) {
            const idx = last - ml - back;
            if (idx < 0 || idx === last) continue; // 最新一根 K 线不画竖线
            lines.push({ t: bars[idx].t, color: lc[back] });
          }
          const alpha = clamp((p.vlineAlpha == null ? 30 : p.vlineAlpha) / 100, 0, 1);
          if (lines.length) out.push({ type: 'vline', label: 'DKJ_VLINE', lines, alpha });
        }
        if (p.verticalRef && baseIdx >= 0) {
          const cols = { 20: '#20242c', 60: RED, 120: BLUE };
          const pts = [];
          for (const back of [20, 60, 120]) {
            const idx = last - ml - back;
            if (idx >= 0) pts.push({ t: bars[baseIdx].t, p: bars[idx].c, color: cols[back], r: 3.4 });
          }
          out.push({ type: 'points', label: 'REF', points: pts });
        }
        if (p.showPrice) {
          const fmt = (v) => (v >= 1000 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v.toFixed(4));
          const items = [];
          const put = (back, bg) => {
            const idx = last - ml - back;
            if (idx < 0) return;
            const prev = idx - 5;
            const above = prev >= 0 ? bars[idx].c > bars[prev].c : true;
            items.push({ t: bars[idx].t, p: bars[idx].c, text: fmt(bars[idx].c), bg, fg: '#16181d', above });
          };
          put(0, '#ffe25a'); put(20, '#c8ccd4'); put(60, '#ff9a9a'); put(120, '#9db8ff');
          out.push({ type: 'labels', label: 'PRICE', items });
        }
      }

      // 推演周期底色（原作 bgcolor）：当前抵扣价位 + moveTime 根之后的「推演位」，画在 K 线下层
      if (p.showTbg) {
        const bands = [];
        const seen = new Set();
        const mt = Math.round(p.moveTime) || 10;
        const put = (back, color, alpha) => {
          const idx = last - ml - back;
          if (idx < 0 || seen.has(idx)) return;
          seen.add(idx);
          bands.push({ t: bars[idx].t, color, alpha });
        };
        put(0, '#ffcc00', 0.06);
        put(20, DARK, 0.11);
        put(60, RED, 0.11);
        put(120, BLUE, 0.11);
        put(mt, '#ffcc00', 0.05);
        put(20 - mt, DARK, 0.05);
        put(60 - mt, RED, 0.05);
        put(120 - mt, BLUE, 0.05);
        if (bands.length) out.push({ type: 'vbands', label: 'TBG', bands });
      }

      // 缺口探测（原作 GapSwitch）：找最近 200 根里「尚未被回补」的跳空，画上下边界虚线
      if (p.showGaps) {
        const segs = [];
        let kept = 0;
        for (let j = 1; j <= Math.min(200, last) && kept < 40; j += 1) {
          const older = last - j;
          const newer = older + 1;
          const bo = bars[older];
          const bn = bars[newer];
          if (!bo || !bn) break;
          if (bo.h < bn.l) {
            // 向上跳空：区间 [bo.h, bn.l]；后续若有更低的低点，上边界下移（部分回补）
            let sup = bn.l;
            for (let i = newer; i <= last; i += 1) if (bars[i].l < sup) sup = bars[i].l;
            if (sup > bo.h) {
              segs.push({ t1: bo.t, t2: bars[last].t, p: bo.h });
              segs.push({ t1: bn.t, t2: bars[last].t, p: sup });
              kept += 1;
            }
          } else if (bo.l > bn.h) {
            // 向下跳空：区间 [bn.h, bo.l]；后续若有更高的高点，下边界上移
            let inf = bn.h;
            for (let i = newer; i <= last; i += 1) if (bars[i].h > inf) inf = bars[i].h;
            if (bo.l > inf) {
              segs.push({ t1: bn.t, t2: bars[last].t, p: inf });
              segs.push({ t1: bo.t, t2: bars[last].t, p: bo.l });
              kept += 1;
            }
          }
        }
        if (segs.length) out.push({ type: 'gaps', label: 'GAP', segs, color: '#8b5cf6' });
      }
      return out;
    },
  },
  VOL: {
    name: 'VOL 成交量',
    // 成交量贴在主图底部（自己一套量纲，不占价格刻度），不再单独开一个副图
    group: '主图',
    pane: 'main',
    params: [P('maLength', '均量周期', 20, 0, 200, 1)],
    label: (p) => `VOL${p.maLength ? ` MA${p.maLength}` : ''}`,
    format: 'vol',
    compute: (bars, p) => {
      const vols = bars.map((b) => b.v);
      const BAND = 0.22;   // 占主图高度的比例
      // alpha 压低：成交量是背景信息，压在 K 线下面时不能抢主图的视线
      const series = [{
        type: 'hist', label: 'VOL', values: vols, colorByBar: true, overlay: BAND, alpha: 0.45,
      }];
      if (p.maLength > 0) {
        series.push({
          type: 'line', label: `MA${p.maLength}`, values: sma(vols, p.maLength), overlay: BAND, width: 1.2, alpha: 0.6,
        });
      }
      return series;
    },
  },
  MACD: {
    name: 'MACD',
    group: '副图',
    pane: 'sub',
    params: [P('fast', '快线', 12, 1, 200, 1), P('slow', '慢线', 26, 1, 400, 1), P('signal', '信号', 9, 1, 100, 1)],
    label: (p) => `MACD(${p.fast},${p.slow},${p.signal})`,
    compute: (bars, p) => {
      const { line, sig, hist } = macdSeries(bars, p.fast, p.slow, p.signal);
      return [
        { type: 'hist', label: 'HIST', values: hist, colorBySign: true },
        { type: 'line', label: 'DIF', values: line },
        { type: 'line', label: 'DEA', values: sig },
      ];
    },
  },
  RSI: {
    name: 'RSI 相对强弱',
    group: '副图',
    pane: 'sub',
    params: [P('length', '周期', 14, 2, 200, 1)],
    label: (p) => `RSI(${p.length})`,
    compute: (bars, p) => [{ type: 'line', label: `RSI(${p.length})`, values: rsiSeries(bars, p.length) }],
    fixedScale: [0, 100],
    guides: [30, 70],
  },
  KDJ: {
    name: 'KDJ 随机指标',
    group: '副图',
    pane: 'sub',
    params: [P('length', '周期', 9, 2, 200, 1), P('m1', 'K平滑', 3, 1, 20, 1), P('m2', 'D平滑', 3, 1, 20, 1)],
    label: (p) => `KDJ(${p.length},${p.m1},${p.m2})`,
    compute: (bars, p) => {
      const { k, d, j } = kdjSeries(bars, p.length, p.m1, p.m2);
      return [
        { type: 'line', label: 'K', values: k },
        { type: 'line', label: 'D', values: d },
        { type: 'line', label: 'J', values: j },
      ];
    },
    fixedScale: [0, 100],
    guides: [20, 80],
  },
  ATR: {
    name: 'ATR 真实波幅',
    group: '副图',
    pane: 'sub',
    params: [P('length', '周期', 14, 1, 200, 1)],
    label: (p) => `ATR(${p.length})`,
    compute: (bars, p) => [{ type: 'line', label: `ATR(${p.length})`, values: atrSeries(bars, p.length) }],
  },
  /**
   * 三个「外部环境」指标：VIX / 比特币恐惧贪婪 / ahr999
   *
   * 它们不是从 K 线算出来的，而是外部日频序列对齐到当前图表的时间轴
   * （`alignToBars` 按自然日取最近一个值，周末/停牌沿用前值）。
   * 数据没拉到时先返回空序列，图上空白，拉到后由 app 触发刷新。
   */
  VIX: {
    name: 'VIX 波动率',
    group: '副图',
    pane: 'sub',
    params: [],
    label: () => 'VIX',
    compute: (bars) => externalSeries(bars, 'vix', 'VIX 期货', '#e0a33e'),
    digits: 2,
    guides: [15, 20, 30],
  },
  FNG: {
    name: '比特币恐惧贪婪',
    group: '副图',
    pane: 'sub',
    params: [],
    label: () => '恐惧贪婪',
    compute: (bars) => externalSeries(bars, 'fng', '恐惧贪婪', '#3b82f6'),
    digits: 0,
    fixedScale: [0, 100],
    guides: [25, 50, 75],
  },
  AHR999: {
    name: 'ahr999 九神指数',
    group: '副图',
    pane: 'sub',
    params: [],
    label: () => 'ahr999',
    compute: (bars) => externalSeries(bars, 'ahr', 'ahr999', '#a855f7'),
    min0: true,
    digits: 3,
    // < 0.45 抄底区，0.45~1.2 定投区，> 1.2 高估（九神原口径）
    guides: [0.45, 1.2],
    guideLabels: ['抄底线 0.45', '定投线 1.2'],
    // 三档分区底色，一眼看出现在处于哪一段（红=贵、绿=便宜，和全站一致）
    zones: [
      { to: 0.45, color: '#089981' },
      { from: 0.45, to: 1.2, color: '#3b82f6' },
      { from: 1.2, color: '#f23645' },
    ],
  },
  /**
   * S&P 500 市场宽度（复刻 TradingView「S&P500 Market Breadth」）
   *
   * 11 个 GICS 行业 + 总分，共 **12 条横带**（和资金流页那张图一致）：
   *   最上面是总分，往下依次 COM / CND / CNS / ENE / FIN / HLT / IND / MAT / REI / TEC / UTL。
   * 每条横带高度固定，**强弱只用颜色表达**（原版 colorFill 的 20 档：低红高绿）。
   *
   * 数据是日频的（500 只成分股算出来），对齐到 K 线时某个交易日要等收盘后才可用
   * （次日 00:00 UTC 生效），否则就是未来函数。
   * 没数据时返回一条空序列，图上先空白，拉到后由 app 触发刷新重画。
   */
  BREADTH: {
    name: 'S&P 500 市场宽度',
    group: '副图',
    pane: 'sub',
    params: [],
    label: () => '市场宽度',
    compute: (bars) => {
      const d = liveBreadth();
      if (!d || !d.dates || !d.dates.length) {
        return [{ type: 'line', label: '等待数据', values: bars.map(() => null) }];
      }

      // 12 条横带：总分在最上，往下 11 个行业（顺序与原版 fill 完全一致）
      const rows = [
        { key: 'TOTAL', values: d.total.map((v) => v / 11) },
        ...SECTORS.map((s, i) => ({ key: s.short, values: d.series[i] })),
      ];
      const N = rows.length;

      return rows.map((row, k) => {
        const aligned = alignToBars(bars, d.dates, row.values);
        return {
          type: 'hist',
          label: row.key,
          // 每行固定占 1 格：values 恒为 1，真正表达强弱的是颜色
          values: aligned.map((v) => (v == null ? null : 1)),
          base: N - 1 - k,
          colors: aligned.map((v) => (v == null ? 'rgba(0,0,0,0)' : breadthColor(v))),
          barRatio: 1,
          noValue: true,
        };
      });
    },
    fixedScale: [0, 12],
    hideAxis: true,   // 12 条横带用颜色表达强弱，y 轴刻度（0/3/6/9/12）没有意义
  },



  /* 对比标的：把另一个品种的收盘价按主图时间轴对齐，再折算到主图的起点价位，
   * 这样两条线从同一点出发，涨跌幅可以直接比（同 AAPL vs BTC 谁更强）。
   * 不在 INDICATOR_ORDER 里 —— 只能从「添加标的」进，不走指标菜单。 */
  COMPARE: {
    name: '对比标的',
    group: '对比',
    pane: 'main',
    params: [],                       // symbol / interval 由上层写入，这里不做参数校验
    label: (p) => `对比 · ${p.symbol || '--'}`,
    compute: (bars, p) => {
      const empty = (msg) => [{ type: 'line', label: msg, values: bars.map(() => null) }];
      const cmp = p.symbol ? liveCompare(p.symbol, p.interval) : null;
      if (!cmp || !cmp.length) return empty(`${p.symbol || '对比'} 等待数据`);

      // 按时间戳**前向填充**对齐：对比标的休市（A股夜间、周末）时保持最后收盘，
      // 曲线在这些时段是水平线，不会断成一节一节
      const vals = new Array(bars.length).fill(null);
      let j = -1;
      for (let i = 0; i < bars.length; i += 1) {
        const t = bars[i].t;
        while (j + 1 < cmp.length && cmp[j + 1].t <= t) j += 1;
        vals[i] = j >= 0 ? cmp[j].c : null;
      }

      // 归一化基准取**最后一个两边都有值**的点：两条线在最新一根重合，
      // 历史差异向左侧展开。用「起点对齐」的话，跨市场对比（A股 vs 港股/美股）
      // 会因为累计涨幅差把对比线整体推到主图上方，K 线被压成一条扁带。
      let i0 = -1;
      for (let i = bars.length - 1; i >= 0; i -= 1) {
        if (vals[i] > 0 && bars[i].c > 0) { i0 = i; break; }
      }
      if (i0 < 0) return empty(`${p.symbol || '对比'} 无重叠区间`);
      const k = bars[i0].c / vals[i0];
      const first = vals.find((v) => v > 0);
      return [{
        type: 'line',
        label: `对比 ${p.symbol}`,
        values: vals.map((v) => (v > 0 ? v * k : null)),
        // 图例上直接读「相对基准涨了百分之多少」，比折算后的绝对价直观
        pctValues: vals.map((v) => (v > 0 ? (v / vals[i0] - 1) * 100 : null)),
        // 整段累计涨幅：没悬停时图例显示这个，否则永远是基准点的 0.00%
        pctTotal: first > 0 ? (vals[i0] / first - 1) * 100 : null,
        width: 1.4,
      }];
    },
  },

  /* ============================================================ SMC 聪明钱（ICT）
   * 8 个指标共用一个 swing 底盘（cachedSwings 按 bars + 周期缓存），
   * 按原库 README 的优先级排列：FVG → 波段 → 结构 → 订单块 → 流动性 →
   * 前高前低 → 时段 → 回撤。全部是纯 K 线计算，不依赖外部数据，所有标的可加。 */

  SMC_FVG: {
    name: 'FVG 公允价值缺口',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('joinConsecutive', '合并连续缺口', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('limit', '显示上限', SMC_LIMIT, 5, 200, 5),
    ],
    label: (p) => `FVG${Number(p.joinConsecutive) === 1 ? ' 合并' : ''}`,
    compute: (bars, p) => {
      const all = smcFvg(bars, Number(p.joinConsecutive) === 1);
      const list = smcLimit(all, p.limit);
      return [{
        type: 'zones',
        label: 'FVG',
        summary: `${all.length} 个缺口`,
        items: list.map((e) => ({
          i1: e.i, i2: smcI2(bars, e.mitigatedIndex),
          p1: e.top, p2: e.bottom,
          dir: e.dir, alpha: 0.13,
          label: e.dir === 1 ? 'FVG ↑' : 'FVG ↓',
        })),
      }];
    },
  },

  SMC_SWING: {
    name: '波段高低点 Swing',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('swingLength', '摆幅周期', SMC_SWING, 1, 200, 1),
      P('showLabels', 'H/L 标签', 1, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
    ],
    label: (p) => `Swing(${p.swingLength})`,
    compute: (bars, p) => {
      const shl = cachedSwings(bars, p.swingLength);
      const pts = [];
      const items = [];
      for (let i = 0; i < bars.length; i += 1) {
        if (shl.hl[i] === null) continue;
        const up = shl.hl[i] === 1;
        pts.push({ t: bars[i].t, p: shl.level[i], color: up ? SMC_H_COLOR : SMC_L_COLOR, r: 3 });
        items.push({
          t: bars[i].t, p: shl.level[i], text: up ? 'H' : 'L',
          bg: up ? SMC_H_COLOR : SMC_L_COLOR, fg: '#ffffff', above: up,
        });
      }
      const out = [{ type: 'points', label: 'SWING', summary: `${pts.length} 个极点`, points: pts }];
      if (Number(p.showLabels) === 1) out.push({ type: 'labels', label: 'HL', items });
      return out;
    },
  },

  SMC_BOSCHOCH: {
    name: 'BOS / CHoCH 结构突破',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('swingLength', '摆幅周期', SMC_SWING, 1, 200, 1),
      P('closeBreak', '按收盘价判突破', 1, 0, 1, 1, 'select', [[0, '关闭（用高低价）'], [1, '开启']]),
      P('limit', '显示上限', SMC_LIMIT, 5, 200, 5),
    ],
    label: (p) => `BOS/CHoCH(${p.swingLength})`,
    compute: (bars, p) => {
      const shl = cachedSwings(bars, p.swingLength);
      const all = smcBosChoch(bars, shl, Number(p.closeBreak) === 1);
      const list = smcLimit(all, p.limit);
      return [{
        type: 'levels',
        label: 'BOS/CHOCH',
        summary: `${all.length} 个结构信号`,
        items: list.map((e) => ({
          i1: e.i, i2: smcI2(bars, e.brokenIndex),
          p: e.level,
          dir: e.dir,
          dash: e.kind === 'BOS' ? [4, 3] : [2, 3],
          label: `${e.kind}${e.dir === 1 ? ' ↑' : ' ↓'}`,
          labelSide: 'left',
        })),
      }];
    },
  },

  SMC_OB: {
    name: 'OB 订单块',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('swingLength', '摆幅周期', SMC_SWING, 1, 200, 1),
      P('closeMitigation', '按收盘价判缓解', 0, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
      P('minStrength', '最小强度 %', 0, 0, 100, 5),
      P('limit', '显示上限', SMC_LIMIT, 5, 200, 5),
    ],
    label: (p) => `OB(${p.swingLength})`,
    compute: (bars, p) => {
      const shl = cachedSwings(bars, p.swingLength);
      const all = smcOrderBlocks(bars, shl, Number(p.closeMitigation) === 1)
        .filter((e) => Number.isFinite(e.percentage) && e.percentage >= p.minStrength);
      const list = smcLimit(all, p.limit);
      return [{
        type: 'zones',
        label: 'OB',
        summary: `${all.length} 个订单块`,
        items: list.map((e) => ({
          i1: e.i, i2: smcI2(bars, e.mitigatedIndex),
          p1: e.top, p2: e.bottom,
          dir: e.dir, alpha: 0.16,
          label: `${e.dir === 1 ? 'OB ↑' : 'OB ↓'} ${e.percentage.toFixed(0)}%`,
        })),
      }];
    },
  },

  SMC_LIQUIDITY: {
    name: '流动性池 Liquidity',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('swingLength', '摆幅周期', SMC_SWING, 1, 200, 1),
      P('rangePercent', '池容差', 0.01, 0.001, 0.1, 0.001),
      P('limit', '显示上限', SMC_LIMIT, 5, 200, 5),
    ],
    label: (p) => `Liq(${p.swingLength},${p.rangePercent})`,
    compute: (bars, p) => {
      const shl = cachedSwings(bars, p.swingLength);
      const all = smcLiquidity(bars, shl, p.rangePercent);
      const list = smcLimit(all, p.limit);
      return [{
        type: 'levels',
        label: 'LIQ',
        summary: `${all.length} 个流动性池`,
        items: list.map((e) => ({
          i1: e.i, i2: smcI2(bars, e.swept == null ? e.end : e.swept),
          p: e.level,
          dir: e.dir,
          dash: [1, 3], width: 1.4,
          label: e.dir === 1 ? 'BSL' : 'SSL',
          labelSide: 'right',
        })),
      }];
    },
  },

  SMC_PREVHL: {
    name: '前高前低 PDH / PDL',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('timeFrame', '参考周期', 3, 0, 5, 1, 'select', SMC_TIMEFRAMES.map((k, i) => [i, k])),
      P('utcOffset', '时区偏移（小时）', 0, -12, 14, 1),
    ],
    label: (p) => `前高前低 ${SMC_TIMEFRAMES[Number(p.timeFrame)] || '1D'}`,
    compute: (bars, p) => {
      const tf = SMC_TIMEFRAMES[Number(p.timeFrame)] || '1D';
      const d = smcPrevHL(bars, tf, p.utcOffset);
      const segH = [];
      const segL = [];
      const pts = [];
      // 同一个参考周期内前高/前低是常数，合并成一段横线，避免逐根画成锯齿
      let s = 0;
      for (let i = 1; i <= bars.length; i += 1) {
        if (i === bars.length || d.high[i] !== d.high[s] || d.low[i] !== d.low[s]) {
          const e = i - 1;
          if (e >= s && bars[s] && bars[e]) {
            if (d.high[s] != null) segH.push({ t1: bars[s].t, t2: bars[e].t, p: d.high[s] });
            if (d.low[s] != null) segL.push({ t1: bars[s].t, t2: bars[e].t, p: d.low[s] });
          }
          s = i;
        }
      }
      for (let i = 0; i < bars.length; i += 1) {
        if (d.brokenHigh[i] && (i === 0 || !d.brokenHigh[i - 1]) && d.high[i] != null) {
          pts.push({ t: bars[i].t, p: d.high[i], dir: 1, r: 3 });
        }
        if (d.brokenLow[i] && (i === 0 || !d.brokenLow[i - 1]) && d.low[i] != null) {
          pts.push({ t: bars[i].t, p: d.low[i], dir: -1, r: 3 });
        }
      }
      return [
        { type: 'gaps', label: 'PDH', color: '#f9a825', segs: segH },
        { type: 'gaps', label: 'PDL', color: '#7F77DD', segs: segL },
        { type: 'points', label: 'BREAK', points: pts, summary: `${pts.length} 次突破` },
      ];
    },
  },

  SMC_SESSIONS: {
    name: '交易时段 Sessions',
    group: 'SMC 聪明钱',
    pane: 'main',
    params: [
      P('session', '时段', 2, 0, 8, 1, 'select', SMC_SESSIONS.map((x, i) => [i, x.label])),
      P('utcOffset', '时区偏移（小时）', 0, -12, 14, 1),
      P('customStart', '自定义开始（时）', 8, 0, 23.5, 0.5),
      P('customEnd', '自定义结束（时）', 16, 0, 23.5, 0.5),
      P('showRange', '时段高低盒', 1, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
    ],
    label: (p) => `时段 · ${(SMC_SESSIONS[Number(p.session)] || SMC_SESSIONS[2]).label}`,
    compute: (bars, p) => {
      const def = SMC_SESSIONS[Number(p.session)] || SMC_SESSIONS[2];
      const d = smcSessions(bars, {
        session: def.key, utcOffset: p.utcOffset,
        customStart: p.customStart, customEnd: p.customEnd,
      });
      const bands = [];
      for (let i = 0; i < bars.length; i += 1) {
        if (d.active[i]) bands.push({ t: bars[i].t, color: '#2962ff', alpha: 0.07 });
      }
      const out = [{ type: 'vbands', label: 'SESSION', summary: `${bands.length} 根在时段内`, bands }];
      if (Number(p.showRange) === 1) {
        const zones = [];
        let s = -1;
        for (let i = 0; i <= bars.length; i += 1) {
          const on = i < bars.length && d.active[i] === 1;
          if (on && s < 0) s = i;
          if (!on && s >= 0) {
            const e = i - 1;
            let hi = -Infinity;
            let lo = Infinity;
            for (let k = s; k <= e; k += 1) {
              if (bars[k].h > hi) hi = bars[k].h;
              if (bars[k].l < lo) lo = bars[k].l;
            }
            if (Number.isFinite(hi) && Number.isFinite(lo)) {
              zones.push({
                i1: s, i2: e + 0.5, p1: hi, p2: lo,
                color: '#2962ff', alpha: 0.05, label: '时段',
              });
            }
            s = -1;
          }
        }
        out.push({ type: 'zones', label: 'RANGE', items: smcLimit(zones, SMC_LIMIT) });
      }
      return out;
    },
  },

  SMC_RETRACEMENT: {
    name: '回撤 Retracement',
    group: 'SMC 聪明钱',
    pane: 'sub',
    params: [
      P('swingLength', '摆幅周期', SMC_SWING, 1, 200, 1),
      P('showDeepest', '最深回撤', 1, 0, 1, 1, 'select', [[0, '关闭'], [1, '开启']]),
    ],
    label: (p) => `回撤(${p.swingLength})`,
    guides: [38.2, 50, 61.8, 78.6],
    digits: 1,
    compute: (bars, p) => {
      const shl = cachedSwings(bars, p.swingLength);
      const r = smcRetracements(bars, shl);
      const out = [{
        type: 'line', label: '当前回撤 %', values: r.current, color: '#2962ff', width: 1.4,
      }];
      if (Number(p.showDeepest) === 1) {
        out.push({
          type: 'line', label: '最深回撤 %', values: r.deepest,
          color: '#f9a825', width: 1, dash: [4, 3],
        });
      }
      return out;
    },
  },
};

export const INDICATOR_ORDER = [
  'MA', 'EMA', 'BOLL', 'VWAP', 'VRVP', 'CHNRMA', 'TWO', 'VOL',
  'MACD', 'RSI', 'KDJ', 'ATR', 'VIX', 'FNG', 'AHR999', 'BREADTH',
  'SMC_FVG', 'SMC_SWING', 'SMC_BOSCHOCH', 'SMC_OB',
  'SMC_LIQUIDITY', 'SMC_PREVHL', 'SMC_SESSIONS', 'SMC_RETRACEMENT',
];

/** 把一个指标实例编译成可直接渲染的序列集合
 *  symbol 传当前图表品种：像最大痛点这种「数据按标的绑定」的指标要据此判断能不能画
 *  （在 BTC 上加了指标再切到股票，不能继续画 BTC 的痛点线）
 */
export function compileIndicator(bars, inst, symbol = null) {
  const def = INDICATORS[inst.type];
  if (!def) return null;
  // 参数兜底：持久化状态被改坏、或脚本直接调用时可能塞进越界值
  // （例如 length=0 会让 sma 算出 NaN），统一夹到指标声明的合法区间
  const params = { ...inst.params };
  for (const p of def.params) {
    // 下拉型参数不能走 Number 兜底（最大痛点的时间窗口是 '24h'，Number('24h') = NaN）。
    // 但也不能一律转字符串：TWO 的「缺口探测」是数值型下拉（0/1），
    // 变成 '0' 之后是真值，会导致关不掉。所以按选项里的原始值回填，保住类型。
    if (p.type === 'select') {
      const hit = Array.isArray(p.options)
        ? p.options.find(([v]) => String(v) === String(params[p.key]))
        : null;
      params[p.key] = hit ? hit[0] : p.def;
      continue;
    }
    // 多选型：过滤掉不认识的值；一个都不剩就回到默认（默认也要复制一份，别共享模块级数组）
    if (p.type === 'multi') {
      const allowed = Array.isArray(p.options) ? p.options.map(([v]) => String(v)) : [];
      const cur = Array.isArray(params[p.key]) ? params[p.key] : [];
      const kept = cur.map(String).filter((v) => allowed.includes(v));
      params[p.key] = kept.length ? kept : [...p.def];
      continue;
    }
    // 文本型（Pine 脚本的 input.string）：原样保留字符串，别走 Number 兜底把它变成 NaN
    if (p.type === 'text') {
      const raw = params[p.key];
      params[p.key] = raw === null || raw === undefined ? p.def : String(raw);
      continue;
    }
    const v = Number(params[p.key]);
    params[p.key] = Number.isFinite(v) ? clamp(v, p.min, p.max) : p.def;
  }
  const series = def.compute(bars, params, symbol, inst).map((s, i) => ({
    ...s,
    // 指标可以自带颜色（如 TWO 的 黑/红/蓝 三色均线），没给才用调色板
    color: s.color || (inst.colors && inst.colors[i]) || SERIES_COLORS[i % SERIES_COLORS.length],
  }));
  // 有些指标的量纲取决于参数，格式交给 def.meta(params) 动态决定
  const meta = typeof def.meta === 'function' ? (def.meta(params) || {}) : {};
  return {
    key: inst.key,
    type: inst.type,
    name: def.label(params),
    pane: def.pane,
    format: meta.format || def.format || 'price',
    macroUnit: meta.macroUnit || null,
    digits: meta.digits != null ? meta.digits : (def.digits == null ? null : def.digits),   // 图例/坐标轴小数位（恐惧贪婪要整数）
    fixedScale: def.fixedScale || null,
    guides: def.guides || [],
    guideLabels: def.guideLabels || [],
    zones: def.zones || null,
    hideAxis: def.hideAxis === true,
    min0: def.min0 === true,                 // 指标值不会为负：坐标轴下限钳到 0，别出现 -0 这种刻度
    includeZero: def.includeZero === true,   // 值域必须跨过 0（溢价这类正负指标）
    series,
    visible: inst.visible !== false,
  };
}
