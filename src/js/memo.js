/* 资金流向数据层：TheMarketMemo 资产表解析 + 相对强度/资金流分析引擎
 *
 * 三张表（同一份 Google Sheet 的三个 sheet）：
 *   Assets    —— 跨资产（权益/固收/商品/比特币）
 *   Structure —— 市场内部结构（大小盘、等权、风格）
 *   Industry  —— 行业与主题
 *
 * 列固定：C=Ticker D=Name E=Price F=1D% H=20R I=60R J=120R K=Rank
 *         L=REL5 M=REL20 N=REL60 O=REL120 P=From2025-12-31 R=Tradetime
 * 表里 R 值是「表内百分位排名」（0-100），REL 是相对基准的区间收益（小数）。
 *
 * 本模块是纯函数、无 DOM，浏览器与 Node 脚本共用。
 */

export const MEMO = {
  sheetId: '1WyvI-BFRHzyzwPA6Yn-uh6F38fs69NI4yuge-QrQYQM',
  docUrl: 'https://docs.google.com/spreadsheets/d/1WyvI-BFRHzyzwPA6Yn-uh6F38fs69NI4yuge-QrQYQM/edit',
  // 这份表带中文后缀，且分类与品种都配了中文名。
  // gviz 的 sheet= 参数对中文名无效（会静默回退到第一张表），所以按 gid 取。
  sheets: ['Assets', 'Structure', 'Industry'],
  gid: { Assets: '1224425390', Structure: '1071980810', Industry: '878537610' },
  sheetTitle: { Assets: 'Assets资产', Structure: 'Structure结构', Industry: 'Industry行业' },
  sheetCn: { Assets: '资产', Structure: '市场结构', Industry: '行业/主题' },
  credit: 'TheMarketMemo',
};

export const SHEET_LABEL = { Assets: '资产', Structure: '结构', Industry: '行业' };

/** 按 gid 取 CSV（gviz 端点，公开表无需鉴权） */
export function gvizUrl(sheet) {
  return `https://docs.google.com/spreadsheets/d/${MEMO.sheetId}/gviz/tq?tqx=out:csv&gid=${MEMO.gid[sheet]}`;
}

/* ------------------------------------------------------------------ 解析 */

/** RFC4180 风格 CSV 解析：支持引号包裹、双引号转义、CRLF */
export function parseCSV(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text == null ? '' : text);
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const strip = (v) => String(v == null ? '' : v).replace(/[\s,%$]/g, '');

/** "155.90" → 155.9；"BATS:INDA" 之类不走这里 */
export function toNum(v) {
  const s = strip(v);
  if (!s || s === '-' || s === 'N/A') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** "-0.40%" → -0.004 */
export function toPct(v) {
  const n = toNum(v);
  return n == null ? null : n / 100;
}

const SECTION_RE = /^\d+\.\s*/;
// 标题行形如 `Assets[资产]`、`Market Structure[市场结构]`
const TITLE_RE = /^[^[\]]+\[[^\]]+\]$/;

const unquote = (s) => String(s == null ? '' : s).trim().replace(/^"+|"+$/g, '').trim();

/** D 列两种形态：分类行是纯中文（公式导出的 `"股票"`），标的行是 `English=中文` */
export function splitNameCell(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const i = s.indexOf('=');
  if (i < 0) return { en: '', cn: unquote(s) };
  return { en: unquote(s.slice(0, i)), cn: unquote(s.slice(i + 1)) };
}

/** 解析单张表 → { title, updated, sections:[{name,cn,groups:[{name,cn,items}]}], items } */
export function parseSheet(sheetTitle, csv) {
  const rows = parseCSV(csv);
  const sheetCn = MEMO.sheetCn[sheetTitle] || sheetTitle;
  const out = { title: sheetTitle, cn: sheetCn, updated: null, sections: [], items: [] };
  let sec = null;
  let grp = null;

  const ensureGroup = (name, cn) => {
    if (!sec) {
      sec = { name: sheetTitle, cn: sheetCn, groups: [] };
      out.sections.push(sec);
    }
    grp = { name, cn: cn || name, items: [] };
    sec.groups.push(grp);
  };

  for (const r of rows) {
    const ticker = String(r[2] == null ? '' : r[2]).trim();
    const nameRaw = String(r[3] == null ? '' : r[3]).trim();
    if (!ticker) continue;
    if (/最新文章/.test(ticker) || TITLE_RE.test(ticker)) continue;
    if (/^\d{4}-\d{2}-\d{2}/.test(ticker)) { out.updated = ticker.slice(0, 10); continue; }
    if (ticker === 'Ticker' || ticker[0] === '*' || ticker[0] === '©') continue;

    // 新表里分类行的 D 列也非空（中文名），所以用「有没有 = 分隔符」区分：
    // 标的行是 `English=中文`，分类行只有中文。
    const isItem = nameRaw.includes('=');
    const parsed = splitNameCell(nameRaw);

    if (!isItem) {
      if (SECTION_RE.test(ticker)) {
        sec = { name: ticker.replace(SECTION_RE, ''), cn: parsed.cn || ticker.replace(SECTION_RE, ''), groups: [] };
        out.sections.push(sec);
        grp = null;
      } else {
        ensureGroup(ticker, parsed.cn);
      }
      continue;
    }

    const item = {
      ticker: ticker.replace(/^(BATS|NYSE|NASDAQ|AMEX):/i, ''),
      rawTicker: ticker,
      name: parsed.en,
      cn: parsed.cn,
      sheet: sheetTitle,
      price: toNum(r[4]),
      chg1d: toPct(r[5]),
      r20: toNum(r[7]),
      r60: toNum(r[8]),
      r120: toNum(r[9]),
      rank: toNum(r[10]),
      rel5: toPct(r[11]),
      rel20: toPct(r[12]),
      rel60: toPct(r[13]),
      rel120: toPct(r[14]),
      ytd: toPct(r[15]),
      tradeTime: String(r[17] == null ? '' : r[17]).trim(),
    };
    if (!grp) ensureGroup('', '');
    item.section = sec ? sec.name : sheetTitle;
    item.sectionCn = sec ? sec.cn : sheetCn;
    item.group = grp.name;
    item.groupCn = grp.cn;
    // 展示用：有中文的板块名优先
    item.groupLabel = grp.cn || grp.name || item.sectionCn || item.section;
    item.groupLabelEn = grp.name || item.section;
    out.items.push(item);
    grp.items.push(item);
  }

  out.sections = out.sections
    .map((s) => ({ ...s, groups: s.groups.filter((g) => g.items.length) }))
    .filter((s) => s.groups.length);
  return out;
}

/** 三表合一 */
export function buildModel(parsed) {
  const model = { updated: null, sheets: {}, all: [] };
  for (const name of MEMO.sheets) {
    const sheet = parsed[name];
    if (!sheet) continue;
    model.sheets[name] = sheet;
    model.all.push(...sheet.items);
    if (!model.updated && sheet.updated) model.updated = sheet.updated;
  }
  return model;
}

/* ------------------------------------------------------------------ 分析 */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 把一组标的的某字段换算成表内百分位（0-100），返回 Map<item, pct> */
function rankMap(items, pick) {
  const arr = [];
  for (const it of items) {
    const v = pick(it);
    if (v != null && Number.isFinite(v)) arr.push({ it, v });
  }
  arr.sort((a, b) => a.v - b.v);
  const n = arr.length;
  const out = new Map();
  arr.forEach((x, i) => out.set(x.it, n > 1 ? (i / (n - 1)) * 100 : 50));
  return out;
}

const bySheet = (items) => {
  const m = new Map();
  for (const it of items) {
    if (!m.has(it.sheet)) m.set(it.sheet, []);
    m.get(it.sheet).push(it);
  }
  return m;
};

/**
 * 核心分析。
 *
 * 三个度量构成资金流判断：
 *   velocity（流速）  = 5 日日均相对超额，代表「眼下资金进出的快慢」
 *   accel（加速度）   = 5 日日均 − 20 日日均，代表「资金是在加速还是减速」
 *   rsLevel（强度位）= 0.5·20R + 0.3·60R + 0.2·120R，代表「资金驻留的水平」
 *
 * flowScore     ：当下资金状态（偏「已发生」）
 * forecastScore ：未来 5–20 日去向（偏「加速度」，权重更高）
 */
export function analyze(model) {
  const items = model.all;

  for (const it of items) {
    it.a5 = it.rel5 == null ? null : it.rel5 / 5;
    it.a20 = it.rel20 == null ? null : it.rel20 / 20;
    it.a60 = it.rel60 == null ? null : it.rel60 / 60;
    it.a120 = it.rel120 == null ? null : it.rel120 / 120;
    it.velocity = it.a5;
    it.accel = it.a5 != null && it.a20 != null ? it.a5 - it.a20 : null;
    it.rsLevel = 0.5 * (it.r20 ?? 50) + 0.3 * (it.r60 ?? 50) + 0.2 * (it.r120 ?? 50);
  }

  const dayPct = new Map();
  const velPct = new Map();
  const accPct = new Map();
  for (const [, list] of bySheet(items)) {
    for (const [k, v] of rankMap(list, (x) => x.chg1d)) dayPct.set(k, v);
    for (const [k, v] of rankMap(list, (x) => x.velocity)) velPct.set(k, v);
    for (const [k, v] of rankMap(list, (x) => x.accel)) accPct.set(k, v);
  }

  for (const it of items) {
    const day = dayPct.has(it) ? dayPct.get(it) : 50;
    const vel = velPct.has(it) ? velPct.get(it) : 50;
    const acc = accPct.has(it) ? accPct.get(it) : 50;
    it.dayPct = day;
    it.velPct = vel;
    it.accPct = acc;

    it.flowScore = clamp(0.45 * it.rsLevel + 0.3 * vel + 0.25 * day, 0, 100);
    it.forecastScore = clamp(0.4 * it.rsLevel + 0.3 * vel + 0.3 * acc, 0, 100);

    // RRG 四象限：x = 中期强度（偏离中位），y = 短中期动能方向
    const x = (it.r60 ?? 50) - 50;
    const y = (it.r20 ?? 50) - (it.r60 ?? 50);
    it.qx = x;
    it.qy = y;
    if (x >= 0 && y >= 0) it.quadrant = 'leading';
    else if (x >= 0 && y < 0) it.quadrant = 'weakening';
    else if (x < 0 && y >= 0) it.quadrant = 'improving';
    else it.quadrant = 'lagging';
  }

  const sortedFlow = items.slice().sort((a, b) => b.flowScore - a.flowScore);
  const sortedForecast = items.slice().sort((a, b) => b.forecastScore - a.forecastScore);

  return {
    ...model,
    items,
    updated: model.updated,
    risk: riskAppetite(items),
    sectors: aggregateSectors(items),
    inflow: sortedForecast.slice(0, 10),
    outflow: sortedForecast.slice(-10).reverse(),
    flowRank: sortedFlow,
    forecastRank: sortedForecast,
    quadrants: countQuadrants(items),
    conclusions: conclusions(items),
  };
}

function find(items, ticker) {
  return items.find((x) => x.ticker === ticker) || null;
}

/** 两个标的的相对超额差（百分点），优先用 20 日，缺失回落到 60 日 */
function spread(items, a, b, field = 'rel20') {
  const A = find(items, a);
  const B = find(items, b);
  if (!A || !B) return null;
  const va = A[field];
  const vb = B[field];
  if (va == null || vb == null) return null;
  return (va - vb) * 100;
}

/**
 * 风险偏好指数（0-100）：>65 进攻，45-65 中性，<45 防御。
 * 每个分量都是「风险资产 − 避险资产」的相对超额，映射到 0-100 后加权。
 */
/** 风险偏好的 7 个分量：每个都是「风险资产 ÷ 避险资产」的相对强弱。
 *  导出给资金流页画悬停迷你图用（成对相对强弱曲线），别在别处再抄一份。 */
export const RISK_PARTS = [
  { key: 'equityBond', label: '股债', pair: ['SPY', 'TLT'], weight: 0.25 },
  { key: 'credit', label: '信用', pair: ['HYG', 'IEF'], weight: 0.2 },
  { key: 'smallCap', label: '小盘', pair: ['IWM', 'SPY'], weight: 0.15 },
  { key: 'breadth', label: '广度', pair: ['RSP', 'SPY'], weight: 0.15 },
  { key: 'em', label: '新兴', pair: ['EEM', 'EFA'], weight: 0.1 },
  { key: 'commodity', label: '商品', pair: ['DBC', 'TLT'], weight: 0.08 },
  { key: 'crypto', label: '加密', pair: ['IBIT', 'TLT'], weight: 0.07 },
];

export function riskAppetite(items) {
  const parts = RISK_PARTS;

  const comps = [];
  let sum = 0;
  let wsum = 0;
  for (const p of parts) {
    let d = spread(items, p.pair[0], p.pair[1], 'rel20');
    if (d == null) d = spread(items, p.pair[0], p.pair[1], 'rel60');
    if (d == null) continue;
    const score = clamp(50 + d * 3, 0, 100);
    comps.push({ key: p.key, label: p.label, delta: d, score, weight: p.weight });
    sum += score * p.weight;
    wsum += p.weight;
  }
  const score = wsum > 0 ? sum / wsum : 50;
  const mood = score >= 65 ? '进攻' : score >= 45 ? '中性' : '防御';
  return { score, mood, components: comps };
}

/** 按分类聚合，得到「资金在往哪个板块去」 */
export function aggregateSectors(items) {
  const map = new Map();
  for (const it of items) {
    const key = `${it.sheet}::${it.section}::${it.group}`;
    if (!map.has(key)) {
      map.set(key, {
        key, sheet: it.sheet, section: it.section, group: it.group || it.section,
        label: it.groupLabel, labelEn: it.groupLabelEn, sectionCn: it.sectionCn,
        n: 0, flow: 0, forecast: 0, vel: 0, acc: 0, rel20: 0, relN: 0, best: null,
      });
    }
    const g = map.get(key);
    g.n += 1;
    g.flow += it.flowScore;
    g.forecast += it.forecastScore;
    g.vel += it.velPct;
    g.acc += it.accPct;
    if (it.rel20 != null) { g.rel20 += it.rel20; g.relN += 1; }
    if (!g.best || it.flowScore > g.best.flowScore) g.best = it;
  }
  const out = [];
  for (const g of map.values()) {
    out.push({
      ...g,
      flow: g.flow / g.n,
      forecast: g.forecast / g.n,
      vel: g.vel / g.n,
      acc: g.acc / g.n,
      rel20: g.relN ? g.rel20 / g.relN : null,
    });
  }
  out.sort((a, b) => b.flow - a.flow);
  return out;
}

export function countQuadrants(items) {
  const c = { leading: 0, weakening: 0, improving: 0, lagging: 0 };
  for (const it of items) c[it.quadrant] += 1;
  return c;
}

const pct1 = (v) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);
const pctP = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}pct`);

/** 自动结论：把数据翻译成中文判断，供页面顶部直接展示 */
export function conclusions(items) {
  const out = [];
  const risk = riskAppetite(items);
  const comp = (k) => risk.components.find((c) => c.key === k);

  out.push({
    tag: '风险偏好',
    text: `${risk.score.toFixed(0)}/100 · ${risk.mood}`
      + (comp('equityBond') ? `，股债相对超额 ${pctP(comp('equityBond').delta)}` : '')
      + (comp('credit') ? `，信用 ${pctP(comp('credit').delta)}` : ''),
  });

  // 最强的板块（按均流向分，样本 ≥ 2）
  const sectors = aggregateSectors(items).filter((s) => s.n >= 2);
  if (sectors.length) {
    const top = sectors[0];
    const bottom = sectors[sectors.length - 1];
    out.push({
      tag: '资金主线',
      text: `${top.label} 均流向 ${top.flow.toFixed(0)} 分（${top.n} 只，20 日相对 ${pct1(top.rel20)}）`
        + `；最弱是 ${bottom.label} ${bottom.flow.toFixed(0)} 分（${pct1(bottom.rel20)}）`,
    });
  }

  // 加速流入：加速度高但强度还不高 —— 左侧布局候选
  const accel = items
    .filter((x) => x.accel != null && x.accPct >= 85 && x.forecastScore >= 55)
    .sort((a, b) => b.accel - a.accel)
    .slice(0, 3);
  if (accel.length) {
    out.push({
      tag: '加速流入',
      text: accel.map((x) => `${x.ticker} ${x.cn || ''}（${x.groupLabel}，5 日 ${pct1(x.rel5)}，加速度 ${(x.accel * 100).toFixed(2)}pct/日）`).join('、'),
    });
  }

  // 减速流出：还在高位但动能在掉
  const fade = items
    .filter((x) => (x.r60 ?? 0) >= 60 && x.accel != null && x.accPct <= 20)
    .sort((a, b) => a.accel - b.accel)
    .slice(0, 3);
  if (fade.length) {
    out.push({
      tag: '动能衰减',
      text: fade.map((x) => `${x.ticker}（60R ${(x.r60 ?? 0).toFixed(0)}，5 日 ${pct1(x.rel5)} vs 20 日 ${pct1(x.rel20)}）`).join('、'),
    });
  }

  // 改善象限：中期弱、短期转强 —— 下一轮轮动候选
  const improving = items
    .filter((x) => x.quadrant === 'improving' && x.accPct >= 70)
    .sort((a, b) => b.forecastScore - a.forecastScore)
    .slice(0, 3);
  if (improving.length) {
    out.push({
      tag: '轮动候选',
      text: improving.map((x) => `${x.ticker} ${x.cn || ''}（${x.groupLabel}，预测 ${x.forecastScore.toFixed(0)} 分）`).join('、'),
    });
  }

  // 广度
  const breadth = spread(items, 'RSP', 'SPY');
  if (breadth != null) {
    out.push({
      tag: '市场广度',
      text: breadth >= 0
        ? `等权跑赢市值权 ${pctP(breadth)}，上涨在扩散，资金不依赖权重股`
        : `等权落后市值权 ${pctP(breadth)}，涨幅集中在权重股，内部结构偏窄`,
    });
  }

  const small = spread(items, 'IWM', 'SPY');
  if (small != null) {
    out.push({
      tag: '大小盘',
      text: small >= 0
        ? `小盘跑赢 ${pctP(small)}，风险偏好向尾部扩散`
        : `小盘落后 ${pctP(small)}，资金仍在往大市值集中`,
    });
  }

  return out;
}

/* ------------------------------------------------------------------ 快照 */

/** 从内置快照 + 可选远端 CSV 组装模型 */
export function modelFromSnapshot(snap) {
  const parsed = {};
  for (const name of MEMO.sheets) {
    const raw = snap && snap.sheets && snap.sheets[name];
    if (!raw || !raw.csv) continue;
    parsed[name] = parseSheet(name, raw.csv);
  }
  return buildModel(parsed);
}

/** 远端拉取（依赖主进程 net:get，白名单需放行 docs.google.com） */
export async function fetchSheets() {
  const api = typeof window !== 'undefined' && window.native && window.native.apiGet;
  if (typeof api !== 'function') throw new Error('当前环境不支持直连');
  const parsed = {};
  for (const name of MEMO.sheets) {
    const res = await api(gvizUrl(name));
    if (!res || !res.ok) throw new Error(`${name} 拉取失败 (${res ? res.status : 'no-res'})`);
    parsed[name] = parseSheet(name, res.body);
  }
  return buildModel(parsed);
}
