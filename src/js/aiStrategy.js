/* AI 策略接入层：自然语言 → 本机 magpie 大模型 → 结构化规格 → 注册进策略模块。
 *
 * 分工：本文件只做 I/O 与编排（提示词、请求、重试、持久化、注册）；
 * 校验 / 编译 / 回测 / 点位计算都在 aiSpec.js（纯函数，可 Node 单测）。
 *
 * 传输：
 *   桌面版 window.native.llmChat(payload) → 主进程 IPC（固定 127.0.0.1，长超时）
 *   浏览器版 POST /api/llm（server.mjs 代理）
 * 两边的返回契约一致：{ ok, status, body }，body 是 OpenAI 兼容响应原文。
 */
import {
  validateSpec, parseModelJson, specToStrategy, describeSpec, levelList, hashSpec,
} from './aiSpec.js';
import { registerStrategy, unregisterStrategy, STRATEGIES } from './strategies.js';
import { catalogText, activeIndicatorsText, colorConvention, programText } from './aiCatalog.js';

const CFG_KEY = 'tl.ai.cfg';
const STORE_KEY = 'tl.ai.strategies';
const STORE_MAX = 12;

export const DEFAULT_CFG = {
  // 默认不预置任何地址与模型：模型接口由使用者自行填写（本机 OpenAI 兼容服务）。
  // 留空时面板会提示「接口地址不能为空」，不会静默连到某个写死的网关。
  base: '',
  model: '',
};

/* ------------------------------------------------------------ 配置 / 存储 */

function readJSON(key, def) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return def;
    const v = JSON.parse(raw);
    return v == null ? def : v;
  } catch { return def; }
}

function writeJSON(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch { return false; }
}

export function loadCfg() {
  const saved = readJSON(CFG_KEY, {}) || {};
  return {
    base: typeof saved.base === 'string' && saved.base ? saved.base : DEFAULT_CFG.base,
    model: typeof saved.model === 'string' && saved.model ? saved.model : DEFAULT_CFG.model,
  };
}

export function saveCfg(patch = {}) {
  const next = Object.assign(loadCfg(), patch);
  writeJSON(CFG_KEY, next);
  return next;
}

/** 已保存的 AI 策略（[{ id, spec, createdAt, name }]） */
export function listSaved() {
  const arr = readJSON(STORE_KEY, []);
  return Array.isArray(arr) ? arr.filter((x) => x && x.spec) : [];
}

function putSaved(spec, id) {
  const arr = listSaved().filter((x) => x.id !== id);
  arr.unshift({ id, spec, name: spec.name, createdAt: Date.now() });
  // 只留最近 N 条，避免 localStorage 被模型输出撑爆
  writeJSON(STORE_KEY, arr.slice(0, STORE_MAX));
}

export function removeSaved(id) {
  writeJSON(STORE_KEY, listSaved().filter((x) => x.id !== id));
  unregisterStrategy(id);
}

/**
 * 启动时把已保存的 AI 策略重新注册进 STRATEGIES。
 * 规格里存的是 JSON，不存函数；每次启动重新编译，改过校验规则后旧数据自动被淘汰。
 * @returns {number} 成功注册的条数
 */
export function hydrateAiStrategies() {
  let n = 0;
  for (const item of listSaved()) {
    const v = validateSpec(item.spec, {});
    if (!v.ok) continue;
    const def = specToStrategy(v.spec);
    if (registerStrategy(def)) n += 1;
  }
  return n;
}

/** 已注册的 AI 策略 id 列表（面板用来标记「AI」徽标 / 删除） */
export function aiStrategyIds() {
  return Object.keys(STRATEGIES).filter((id) => STRATEGIES[id] && STRATEGIES[id].ai);
}

/* ------------------------------------------------------------ 模型调用 */

const ENDPOINT = (base) => `${String(base).replace(/\/+$/, '')}/chat/completions`;

async function transport(payload) {
  const native = typeof window !== 'undefined' ? window.native : null;
  if (native && typeof native.llmChat === 'function') {
    return native.llmChat(payload);
  }
  const res = await fetch('/api/llm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return { ok: false, status: res.status, body: `HTTP ${res.status}` };
  return res.json();
}

/** 从 { ok, status, body } 提取可读原因：优先 JSON 里的 error.message，其次纯文本 */
function detailOf(r) {
  const status = (r && r.status) || 0;
  const raw = r && typeof r.body === 'string' ? r.body.trim() : '';
  if (raw) {
    try {
      const j = JSON.parse(raw);
      const e = j && ((j.error && (j.error.message || j.error)) || j.message);
      if (typeof e === 'string' && e.trim()) return e.trim().slice(0, 160);
    } catch { /* 非 JSON，按纯文本处理 */ }
    if (raw[0] !== '<') return raw.slice(0, 160);
  }
  return status ? `接口无响应（HTTP ${status}）` : '接口无响应（网络）';
}

/** 地址校验：规则与主进程 localLlmBase() 一致，只放行 loopback */
export function checkBase(base) {
  const s = String(base || '').trim();
  if (!s) return { ok: false, msg: '接口地址不能为空' };
  let u;
  try { u = new URL(s); } catch { return { ok: false, msg: '地址格式不对，需要以 http:// 开头' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, msg: '只支持 http / https 协议' };
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) {
    return { ok: false, msg: '只支持本机地址（127.0.0.1 / localhost）；云 API 需要 Key，当前未开放' };
  }
  return { ok: true, msg: '' };
}

/** 探测本机模型是否可用（面板上的状态条） */
export async function probe() {
  const cfg = loadCfg();
  try {
    const r = await transport({ mode: 'models', base: cfg.base });
    if (!r || r.ok === false) {
      return { ok: false, detail: detailOf(r), cfg };
    }
    let list = [];
    try {
      const data = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
      list = (data && Array.isArray(data.data)) ? data.data.map((m) => m.id) : [];
    } catch { /* 模型列表解析失败不影响可调用性判断 */ }
    return { ok: true, models: list, cfg };
  } catch (err) {
    return { ok: false, detail: String(err && err.message ? err.message : err), cfg };
  }
}

async function callModel(messages, cfg, opts = {}) {
  const once = async (withJson) => {
    const payload = {
      mode: 'chat',
      base: cfg.base,
      model: cfg.model,
      messages,
      temperature: 0.2,
      max_tokens: opts.maxTokens || 2400,
    };
    if (withJson) payload.response_format = { type: 'json_object' };
    const r = await transport(payload);
    if (!r || r.ok === false) {
      const status = (r && r.status) || 0;
      const raw = String((r && r.body) || '');
      // 地址被主进程拒绝（非本机）：重试无意义，直接带原因抛出
      if (/BASE_NOT_ALLOWED|接口地址不受支持/.test(raw)) {
        throw new Error(`模型接口调用失败：${detailOf(r)}`);
      }
      // 部分网关不认 response_format，400/422/404 时退回纯提示词约束
      if (withJson && (status === 400 || status === 422 || status === 404)) return once(false);
      throw new Error(`模型接口调用失败：${detailOf(r)}`);
    }
    const data = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const content = msg && typeof msg.content === 'string' ? msg.content : '';
    if (!content.trim()) throw new Error('模型返回了空内容');
    return { content, usage: data.usage || null };
  };
  return once(true);
}

/* ------------------------------------------------------------ 提示词 */

const CATALOG = catalogText();
const PROGRAM = programText();

const SYSTEM_PROMPT = `你是量化策略编译器。把用户的中文策略描述翻译成一份严格的 JSON「策略规格」。
只输出 JSON 对象本体：不要 Markdown 代码围栏、不要解释文字、不要注释。

## 规格结构
{
  "name": "策略名（≤12 个汉字）",
  "type": "trend|mean_reversion|breakout|grid|dca|momentum|other",
  "engine": "rules|ladder",
  "side": "long",
  "timeframe": "1h",
  "confidence": 0.0~1.0,
  "summary": "一句话说明策略做什么",
  "reasoning": "为什么这样设计：识别到的意图、用到的程序内指标、参数取值依据（≤200 字）",
  "params": [{"key":"fast","label":"快线周期","value":20,"min":2,"max":200,"step":1,"unit":"","reason":"为什么取这个值"}],
  "entry": {"all":[{"left":{"ind":"ema","lenParam":"fast"},"op":"crossUp","right":{"ind":"ema","lenParam":"slow"}}]},
  "exit": {"stopLossPct":2,"takeProfitPct":6,"trailPct":0},
  "sizing": {"amount":1000},
  "levels": {"support":[],"resistance":[]}
}

## engine 二选一
- "rules"：条件式进出场。必须给 entry；exit 至少给 stopLossPct / takeProfitPct / signal 之一（写 0 表示关闭该项）。
- "ladder"：越跌越买的分批补仓（马丁 / 网格 / 定投补仓类描述用这个）。此时**不要**给 entry / exit / sizing，
  params 必须且只能包含这 8 个键：baseOrder、addOrder、dropPct、multiplier、takeProfitPct、maxLayers、feePct、cooldown。

## 你能调用的计算原语（规则引擎，name 必须取自这里）
close / open / high / low / volume / hlc3 / const
sma(len) / ema(len) / rma(len) / rsi(len) / atr(len) / hh(len) / ll(len)
boll_up(len,k) / boll_mid(len) / boll_dn(len)
macd_dif(fast,slow,signal) / macd_dea(fast,slow,signal)
kdj_k(len,smoothK,smoothD) / kdj_d(...) / kdj_j(...)
cci(len) / wpr(len) / obv / vwap

- 每个操作数都可以加 "shift":N，表示取 N 根之前的值。例：{"ind":"close","shift":20} = 20 根前的收盘价。
- 周期参数优先用 "lenParam":"参数名" 引用 params（用户改参数会真的改变指标），也可直接写 "len":20。
- 算子 op：">" "<" ">=" "<=" "crossUp"（上穿）"crossDown"（下穿）。
- 条件组：{"all":[...]} 全部满足 / {"any":[...]} 任一满足；可嵌套两层，单组不超过 6 条。
- 数值范围：len 2~400，k 0.5~5，fast 2~200，slow 3~400，signal 2~100，smoothK/smoothD 1~20，shift 0~400。
- 禁止未来函数：信号只在已收盘 K 线上成立，只能引用当前或更早的值。

## 程序内指标清单（这是本程序界面上真实存在的指标，以及它们和你原语的对应关系）
${CATALOG}

## 程序全貌（标的 / 周期 / 字段 / 边界）
${PROGRAM}

## 用户提到程序内指标时怎么处理（很重要）
1. 先认名字。用户说的「two 指标 / TWO / 双均线抵扣价」就是清单里的 TWO，**不要**理解成「两个条件」或「two 个指标」。
   同理「量分布」= VRVP、「聪明钱 / SMC」= SMC_* 系列。
2. 标 ✅ 的直接映射到原语：MA→sma；EMA→ema；BOLL→boll_up/mid/dn；MACD→macd_dif/dea；RSI→rsi；
   KDJ→kdj_k/d/j；ATR→atr；VOL→volume；VWAP→vwap；CHNRMA→rma。
3. 标 ✅需组合 的按清单写法组合。例如 TWO 的「K 线变青（强多）」必须三个条件同时成立，
   三个比较里第三个是 {"ind":"close","shift":20}；「变深（强空）」把三个 > 改成 <。
4. 标 ❌ 的（VRVP、VIX、FNG、AHR999、BREADTH、MAXPAIN、CBPI、HYPERLIQ、SMC_LIQUIDITY、SMC_SESSIONS）
   不要硬编：在 warnings 里写「程序内 X 仅用于显示，回测引擎无法使用」，并给出最接近的可回测替代。
5. 用户说「我图上的 XX」时，以「当前图上已添加的指标」里的实际参数为准，不要另编一套周期。
6. 不要在 reasoning 里说「用户提到的指标含义不明确」——先查这份清单；清单里没有的才说明不支持。

## K 线颜色怎么说
本程序没有黑色 K 线。若图上加了 TWO：绿/青 = 强多（收盘同时高于 EMA20、SMA20、20 根前收盘），
黑/深 = 强空（三条同时低于）。若没加 TWO：绿/红按涨跌配色理解，并要在 reasoning 里说明你采用的是哪种解释。

## 硬性要求
1) params 里每个参数都必须有 reason（中文，一句话）。风控参数建议也放进 params：
   orderAmount（单次金额）、stopLossPct、takeProfitPct、trailPct、feePct、cooldown，引擎会优先读参数表。
2) 止损 0.5~10%、止盈 0.5~30% 是常规区间；盈亏比明显不合理时要在 reasoning 里说明。
3) levels 可以留空：本地会根据成交价与摆动高低点自动算支撑/阻力，不要瞎报价格。
4) 只做多（side 固定 "long"）。用户提到做空时，在 reasoning 里说明本版仅支持做多。
5) 用户描述过于笼统时，选择最贴近的经典结构并给出稳健默认参数，不要反问。

## 示例 1（条件式）
{"name":"双均线趋势","type":"trend","engine":"rules","side":"long","timeframe":"1h","confidence":0.78,
"summary":"快线上穿慢线做多，跌破止损或达到止盈离场","reasoning":"用户要趋势跟随，程序里的 MA/EMA 对应 sma/ema；加密 1h 波动大，止损 2%、止盈 6% 保证 3:1 盈亏比。",
"params":[{"key":"fast","label":"快线周期","value":20,"min":2,"max":200,"step":1,"unit":"","reason":"20 根覆盖约一天，噪声与滞后平衡"},
{"key":"slow","label":"慢线周期","value":60,"min":3,"max":400,"step":1,"unit":"","reason":"60 根约两天半，代表中期方向"},
{"key":"stopLossPct","label":"止损","value":2,"min":0,"max":50,"step":0.1,"unit":"%","reason":"跌破入场价 2% 视为结构失效"},
{"key":"takeProfitPct","label":"止盈","value":6,"min":0,"max":200,"step":0.1,"unit":"%","reason":"盈亏比 3:1，覆盖震荡期的假信号成本"},
{"key":"orderAmount","label":"单次金额","value":1000,"min":1,"max":1000000000,"step":10,"unit":"USDT","reason":"按示例资金"}],
"entry":{"all":[{"left":{"ind":"ema","lenParam":"fast"},"op":"crossUp","right":{"ind":"ema","lenParam":"slow"}}]},
"exit":{"stopLossPct":2,"takeProfitPct":6,"trailPct":0},"sizing":{"amount":1000},"levels":{"support":[],"resistance":[]}}

## 示例 2（程序内指标 TWO 的 K 线三色，用户说「变绿买入、变黑卖出」）
{"name":"TWO三色强多","type":"trend","engine":"rules","side":"long","timeframe":"5m","confidence":0.8,
"summary":"TWO 指标 K 线转强多青时买入，转强空深色时离场","reasoning":"用户说的 two 指标就是程序内的 TWO（双均线抵扣价体系），K 线三色由收盘与 EMA20、SMA20、20 根前收盘共同决定；按清单把强多/强空翻成三个条件，5m 噪声大故额外加 1.5% 止损。",
"params":[{"key":"orderAmount","label":"单次金额","value":1000,"min":1,"max":1000000000,"step":10,"unit":"USDT","reason":"示例资金"},
{"key":"stopLossPct","label":"止损","value":1.5,"min":0,"max":50,"step":0.1,"unit":"%","reason":"5m 单根振幅约 0.5%，1.5% 留足回撤空间"}],
"entry":{"all":[
{"left":{"ind":"close"},"op":">","right":{"ind":"ema","len":20}},
{"left":{"ind":"close"},"op":">","right":{"ind":"sma","len":20}},
{"left":{"ind":"close"},"op":">","right":{"ind":"close","shift":20}}]},
"exit":{"stopLossPct":1.5,"takeProfitPct":0,"trailPct":0,
"signal":{"all":[
{"left":{"ind":"close"},"op":"<","right":{"ind":"ema","len":20}},
{"left":{"ind":"close"},"op":"<","right":{"ind":"sma","len":20}},
{"left":{"ind":"close"},"op":"<","right":{"ind":"close","shift":20}}]}},
"sizing":{"amount":1000},"levels":{"support":[],"resistance":[]}}

## 示例 3（阶梯补仓）
{"name":"保守马丁","type":"grid","engine":"ladder","side":"long","timeframe":"1h","confidence":0.7,
"summary":"每跌 3% 加仓一次，均价上方 2% 止盈","reasoning":"用户描述为越跌越买、反弹止盈；层数限制在 6 层控制尾部风险，倍数 1.5 避免资金曲线过陡。",
"params":[{"key":"baseOrder","label":"首单金额","value":1000,"min":1,"max":1000000000,"step":10,"unit":"USDT","reason":"首仓试探"},
{"key":"addOrder","label":"加仓金额","value":1500,"min":1,"max":1000000000,"step":10,"unit":"USDT","reason":"第二档金额"},
{"key":"dropPct","label":"补仓跌幅","value":3,"min":0.1,"max":50,"step":0.1,"unit":"%","reason":"3% 覆盖 1h 级别常态回撤"},
{"key":"multiplier","label":"加仓倍数","value":1.5,"min":1,"max":10,"step":0.1,"unit":"×","reason":"1.5 倍比 2 倍更温和"},
{"key":"takeProfitPct","label":"止盈幅度","value":2,"min":0.1,"max":50,"step":0.1,"unit":"%","reason":"反弹到均价上方 2% 即走"},
{"key":"maxLayers","label":"最大层数","value":6,"min":1,"max":200,"step":1,"unit":"层","reason":"6 层约需 9 倍首单资金"},
{"key":"feePct","label":"手续费","value":0.05,"min":0,"max":5,"step":0.01,"unit":"%","reason":"合约双边常见费率"},
{"key":"cooldown","label":"平仓间隔","value":1,"min":0,"max":100,"step":1,"unit":"根","reason":"平仓后等一根再开新一轮"}]}`;

const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

/** 把当前图表上下文压成提示词：只放必要行情，别把 500 根 K 线全塞进去 */
export function buildContext(chart, extra = {}) {
  const bars = (chart && Array.isArray(chart.bars)) ? chart.bars : [];
  const n = bars.length;
  const last = n ? bars[n - 1] : null;
  const tail = bars.slice(-40);
  const hi = n ? Math.max(...bars.slice(-120).map((b) => b.h)) : null;
  const lo = n ? Math.min(...bars.slice(-120).map((b) => b.l)) : null;
  const fmtT = (t) => {
    const d = new Date(t * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
      + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  return Object.assign({
    symbol: (chart && chart.symbol) || '',
    interval: (chart && chart.interval) || '',
    price: last ? round(last.c, 6) : null,
    count: n,
    range: hi && lo ? { high: round(hi, 6), low: round(lo, 6) } : null,
    tail: tail.map((b) => `${fmtT(b.t)} ${round(b.o, 6)} ${round(b.h, 6)} ${round(b.l, 6)} ${round(b.c, 6)}`).join('\n'),
    // 让模型「看见」用户界面上正在用的东西：图上的指标实例与涨跌配色
    indicators: activeIndicatorsText(chart),
    colors: colorConvention(chart),
  }, extra);
}

export function buildMessages(userText, ctx) {
  const lines = [
    `标的：${ctx.symbol || '未知'}　周期：${ctx.interval || '未知'}　最新价：${ctx.price}`,
    ctx.colors ? `涨跌配色：${ctx.colors}` : '',
    ctx.range ? `最近 ${Math.min(ctx.count || 120, 120)} 根区间：最高 ${ctx.range.high} / 最低 ${ctx.range.low}` : '',
    ctx.count ? `可用 K 线 ${ctx.count} 根` : '',
    ctx.indicators ? `当前图上已添加的指标：\n${ctx.indicators}` : '',
    ctx.peers && ctx.peers.length
      ? `用户自选里的其它标的（仅供你判断他要对比什么，回测不能用它们的数据）：${ctx.peers.slice(0, 12).join(' / ')}`
      : '',
    ctx.tail ? `最近 K 线（时间 开 高 低 收）：\n${ctx.tail}` : '',
    '',
    `用户策略描述：${String(userText || '').trim()}`,
  ].filter(Boolean);
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * 生成策略：请求 → 解析 → 校验 →（失败则带错误重试一次）→ 返回规格。
 * @returns {Promise<{ok:boolean, spec?:object, warnings?:string[], raw?:string, errors?:string[]}>}
 */
export async function generateStrategy(userText, ctx) {
  const cfg = loadCfg();
  const messages = buildMessages(userText, ctx);
  const errors = [];

  for (let round = 0; round < 2; round += 1) {
    let out;
    try {
      out = await callModel(messages, cfg);
    } catch (err) {
      return { ok: false, errors: [String(err && err.message ? err.message : err)] };
    }
    const parsed = parseModelJson(out.content);
    if (!parsed.ok) {
      errors.push(parsed.error);
      messages.push({ role: 'assistant', content: out.content });
      messages.push({
        role: 'user',
        content: `上一版不是合法 JSON（${parsed.error}）。请重新输出**完整**的 JSON 对象，不要解释、不要代码围栏。`,
      });
      continue;
    }
    const v = validateSpec(parsed.value, ctx);
    if (!v.ok) {
      errors.push(...v.errors);
      messages.push({ role: 'assistant', content: out.content });
      messages.push({
        role: 'user',
        content: `这版规格未通过校验：\n- ${v.errors.slice(0, 8).join('\n- ')}\n`
          + '请修正这些问题，重新输出**完整** JSON（结构不变，不要只给差异，不要解释）。',
      });
      continue;
    }
    const notes = crossSymbolNotes(userText, ctx);
    const warnings = Array.from(new Set([...(v.warnings || []), ...notes]));
    if (warnings.length) v.spec.warnings = warnings;
    return { ok: true, spec: v.spec, warnings, raw: out.content, usage: out.usage };
  }
  return { ok: false, errors: errors.length ? errors : ['模型输出无法解析'] };
}

const SUFFIX_RE = /\.(P|SH|SZ|BJ|HK|US|IDX|MT|FX)$/;
const QUOTE_RE = /(USDT|USDC|BUSD|USD)$/;

/** 从自选代码里取基础代号：BTCUSDT→BTC，600519.SH→600519，EURUSD.FX→EURUSD */
function baseTicker(sym) {
  return String(sym || '').toUpperCase().replace(SUFFIX_RE, '').replace(QUOTE_RE, '');
}

/**
 * 标的一致性兜底：用户说的是 ETH、图表是 BTCUSDT 时，模型很容易「就地生成一个 BTC 策略」
 * 而不吭声。这里按自选里的真实代码做一次词边界匹配，命中就补一条 warning——
 * 不阻断生成（策略本身仍可用），但用户必须看到「回测跑的不是他说的那个标的」。
 */
export function crossSymbolNotes(userText, ctx) {
  const text = String(userText || '').toUpperCase();
  const cur = String((ctx && ctx.symbol) || '').toUpperCase();
  const peers = Array.isArray(ctx && ctx.peers) ? ctx.peers : [];
  if (!text || !cur) return [];
  const curBase = baseTicker(cur);
  const out = [];
  for (const sym of peers) {
    const base = baseTicker(sym);
    if (!base || base.length < 2) continue;
    if (curBase && (base === curBase || curBase.includes(base) || base.includes(curBase))) continue;
    if (new RegExp(`(^|[^A-Z0-9])${base}([^A-Z0-9]|$)`).test(text)) {
      out.push(`用户提到 ${base}，但回测按当前图表标的 ${cur} 执行`);
    }
  }
  return out.slice(0, 2);
}

/** 注册 + 入库，返回 strategies.js 里的定义（含 id） */
export function installSpec(spec) {
  const def = specToStrategy(spec);
  registerStrategy(def);
  putSaved(spec, def.id);
  // 通知面板重建策略下拉框：安装可能由面板之外的调用方触发（测试钩子 / 以后的导入功能）
  try {
    window.dispatchEvent(new CustomEvent('tl:ai-installed', { detail: { id: def.id } }));
  } catch { /* Node 环境没有 window */ }
  return def;
}

export { describeSpec, levelList, hashSpec, specToStrategy };
