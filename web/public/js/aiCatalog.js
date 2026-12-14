/* 程序能力清单：把「图表里能加哪些指标」和「规则引擎能算哪些原语」对齐后交给模型。
 *
 * 为什么需要它：用户说「用 two 指标、K 线变绿买入、变黑卖出」时，
 * 模型并不知道本程序里有一个叫 TWO 的指标（双均线 + 抵扣价 + K 线三色），
 * 只能把 "two 指标" 猜成 "两个条件"，生成出完全不相干的策略。
 * 这不是模型笨，是我们没告诉它程序里有什么。
 *
 * 本文件是「告诉它 + 让它能调用」的唯一事实来源：
 *   · FACTS 手工维护语义与可回测性（新增指标时必须同步）；
 *   · 参数列表从 INDICATORS 注册表实时读取，不会和界面脱节。
 */
import { INDICATORS as APP_INDICATORS, INDICATOR_ORDER } from './indicators.js';

/**
 * engine:
 *   'direct'  引擎有同名原语，直接用
 *   'compose' 需要用原语组合表达（这里写清怎么组）
 *   'approx'  只能近似，必须告知用户
 *   'none'    回测引擎无法表达（外部数据 / 横截面 / 结构识别）
 */
const FACTS = {
  MA: { engine: 'direct', to: 'sma(len)', desc: '简单移动平均线' },
  EMA: { engine: 'direct', to: 'ema(len)', desc: '指数移动平均线' },
  BOLL: { engine: 'direct', to: 'boll_up / boll_mid / boll_dn(len, k=mult)', desc: '布林带（中轨 + 上下轨）' },
  VWAP: { engine: 'direct', to: 'vwap', desc: '成交量加权均价（自数据起点累计）' },
  VRVP: { engine: 'none', desc: '可视区间成交量分布：按价格分桶的横截面柱状图，没有逐根序列，规则引擎无法回测' },
  CHNRMA: { engine: 'direct', to: 'rma(len)，len 取 7/19/37/61/91/127/217/331/397', desc: '六边形数列 RMA 均线组（价源 hlc3）' },
  TWO: {
    engine: 'compose',
    desc: 'TWO 双均线抵扣价体系（作者 yiimeng）。图上画 SMA(20/60/120) 实线 + EMA(20/60/120) 虚线；'
      + 'K 线三色：强多=青 #00c9b7、强空=深 #20242c、其余=银 #b6bcc8。'
      + '强多 = 收盘 > EMA20 且 收盘 > SMA20 且 收盘 > 20 根前收盘；'
      + '强空 = 收盘 < EMA20 且 收盘 < SMA20 且 收盘 < 20 根前收盘。'
      + '另有抵扣价竖线 / 缺口探测 / 推演底色，只影响显示，不影响信号。',
    to: '强多：{"all":[{"left":{"ind":"close"},"op":">","right":{"ind":"ema","len":20}},'
      + '{"left":{"ind":"close"},"op":">","right":{"ind":"sma","len":20}},'
      + '{"left":{"ind":"close"},"op":">","right":{"ind":"close","shift":20}}]}；强空把三个 > 改成 <',
  },
  VOL: { engine: 'direct', to: 'volume（或 sma(volume) 看作均量）', desc: '成交量柱，贴在主图底部' },
  MACD: { engine: 'direct', to: 'macd_dif(fast,slow,signal) / macd_dea(...)', desc: 'DIF 与 DEA（信号线）' },
  RSI: { engine: 'direct', to: 'rsi(len)', desc: '相对强弱指标 0~100' },
  KDJ: { engine: 'direct', to: 'kdj_k / kdj_d / kdj_j(len, smoothK=m1, smoothD=m2)', desc: '随机指标，J 可超出 0~100' },
  ATR: { engine: 'direct', to: 'atr(len)', desc: '平均真实波幅，常用于设止损距离' },
  VIX: { engine: 'none', desc: '恐慌指数：外部数据源，图表只做展示，规则引擎拿不到' },
  FNG: { engine: 'none', desc: '加密恐惧贪婪指数：外部数据' },
  AHR999: { engine: 'none', desc: 'BTC 定投指标：依赖外部币价/估值序列' },
  BREADTH: { engine: 'none', desc: '市场宽度：跨标的聚合数据' },
  MAXPAIN: { engine: 'none', desc: '期权最大痛点：跨期权链数据' },
  CBPI: { engine: 'none', desc: 'Coinbase 溢价指数：外部交易所价差' },
  HYPERLIQ: { engine: 'none', desc: '清算热力：外部强平数据' },
  SMC_FVG: { engine: 'approx', desc: '公允价值缺口（结构识别），可用 hh/ll + shift 近似，需说明误差' },
  SMC_SWING: { engine: 'approx', to: 'hh(len) / ll(len)', desc: '摆动高低点' },
  SMC_BOSCHOCH: { engine: 'approx', desc: '结构突破 / 性质转变，可用 hh/ll 突破近似' },
  SMC_OB: { engine: 'approx', desc: '订单块，可由最近的反向 K 线区间近似' },
  SMC_LIQUIDITY: { engine: 'none', desc: '流动性池：几何标注，无逐根数值' },
  SMC_PREVHL: { engine: 'compose', to: 'hh(len) / ll(len) 配合 shift', desc: '前高前低' },
  SMC_SESSIONS: { engine: 'none', desc: '交易时段着色：时间维度，不是价格序列' },
  SMC_RETRACEMENT: { engine: 'approx', desc: '斐波那契回撤：可用 hh/ll 计算比例位' },
};

const paramText = (def) => {
  const list = Array.isArray(def.params) ? def.params : [];
  if (!list.length) return '无参数';
  // 只列前 4 个：VRVP 这种十几个参数全列出来会把清单撑成噪音，模型只需要知道有哪些键
  const head = list.slice(0, 4).map((p) => `${p.key}=${p.def}`);
  return head.join(', ') + (list.length > 4 ? `, …共 ${list.length} 项` : '');
};

const ENGINE_TAG = {
  direct: '✅ 可直接用',
  compose: '✅ 需组合表达',
  approx: '⚠️ 只能近似',
  none: '❌ 无法回测',
};

/** 完整能力清单（进系统提示词，一次生成、内容稳定） */
export function catalogText() {
  const groups = new Map();
  for (const id of INDICATOR_ORDER) {
    const def = APP_INDICATORS[id];
    if (!def) continue;
    const g = def.group || '其他';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push({ id, def, fact: FACTS[id] || { engine: 'approx', desc: '未登记语义，谨慎使用' } });
  }
  const lines = [];
  for (const [g, items] of groups) {
    lines.push(`【${g}】`);
    for (const { id, def, fact } of items) {
      const tag = ENGINE_TAG[fact.engine] || ENGINE_TAG.approx;
      const to = fact.to ? `；引擎写法：${fact.to}` : '';
      lines.push(`- ${id}「${def.name}」参数(${paramText(def)}) ${tag}：${fact.desc}${to}`);
    }
  }
  return lines.join('\n');
}

/** 当前图表上已经加了哪些指标（模型据此判断「用我图上的 XX」指什么） */
export function activeIndicatorsText(chart) {
  const list = chart && Array.isArray(chart.indicators) ? chart.indicators : [];
  const shown = list.filter((i) => i && APP_INDICATORS[i.type] && i.visible !== false);
  if (!shown.length) return '当前图上没有额外指标（只有 K 线本体）';
  return shown.map((i) => {
    const def = APP_INDICATORS[i.type];
    const ps = (def.params || [])
      .map((p) => `${p.label}=${i.params && i.params[p.key] !== undefined ? i.params[p.key] : p.def}`)
      .join('，');
    return `- ${i.type}「${def.name}」${ps ? `（${ps}）` : ''}`;
  }).join('\n');
}

/** 涨跌配色的口径（影响「K 线变绿」这类描述怎么翻译） */
export function colorConvention(chart) {
  const mode = chart && chart.updown === 'us' ? 'us' : 'cn';
  return mode === 'us'
    ? '当前为美式配色：涨=绿、跌=红'
    : '当前为中国配色：涨=红、跌=绿（默认）';
}

/**
 * 程序全貌：标的 / 周期 / 字段 / 回测边界 / 与策略无关的功能。
 * 与 app.js::MARKETS、feed.js::INTERVALS、feed.js::STOCK_SUFFIX、metal.js、forex.js 同步维护。
 */
export function programText() {
  return [
    '【标的与数据（本程序真实支持的）】',
    '- 市场：加密、A股、港股、美股、指数（含贵金属 / 原油）、外汇、宏观。',
    '- 代码写法：加密现货 BTCUSDT（无后缀）；永续合约加 .P（BTCUSDT.P，币安 U 本位）；',
    '  A股 600519.SH / 000001.SZ / 688981.SH（.SH .SZ .BJ）；港股 00700.HK；美股 AAPL.US；',
    '  指数 000001.IDX / UDI.IDX（美元指数）；贵金属与原油 GC00Y.MT / XAU.MT / CL.MT / USOIL.MT；',
    '  外汇 EURUSD.FX / USDJPY.FX（24×5）；宏观 MACRO:cn_cpi（月 / 季频率，只有单值序列）。',
    '- 周期：1m / 5m / 15m / 30m / 1h / 4h / 1d / 1w / 1M（宏观另有 1Q）。',
    '- 每根 K 线字段：时间、开、高、低、收、成交量。部分指数与宏观没有成交量。',
    '- 股票日线及以上做拆股前复权，分钟线不复权；美股盘前/盘后价只在价格轴标注，不属于 K 线，不能用于回测。',
    '- 同一标的不同数据源价格可能有细微差异；能翻到多久的历史取决于数据源与本地缓存。',
    '',
    '【回测边界（必须遵守，别硬编）】',
    '- 策略只作用于「当前图表的那一个标的 + 一个周期」，条件里只能引用它自己的 OHLCV 与原语。',
    '- 不支持跨标的 / 跨周期条件（如「BTC 涨则买 ETH」「用 4h 趋势做 1h」）。用户这样要求时，',
    '  在 warnings 写「回测引擎只支持单标的单周期」，并给出用当前标的自身结构的替代方案。',
    '- 宏观、VRVP、VIX / FNG / AHR999 / BREADTH / MAXPAIN / CBPI / HYPERLIQ、SMC 的几何标注，',
    '  都只用于界面显示，不能进回测条件（清单里标 ❌ 的就是这些）。',
    '- 策略不改标的、不改周期；用户想换标的请让他自己切图表，不要生成切换字段。',
    '- 用户描述里的标的与「当前图表标的」不同时（图表是 BTCUSDT 而他说买 ETH），不能装作没看见：',
    '  按当前标的生成等价策略，并在 warnings 第一条写「用户要求的是 ETH，本回测按当前图表标的 BTCUSDT 执行」。',
    '',
    '【成交口径（回测与实盘同口径，写参数时按这个来）】',
    '- 信号在已收盘 K 线上确认；入场按该根收盘价市价成交。',
    '- 止损 / 止盈是限价单：成交价取挂单价，跳空则按开盘价（不给更优价）；同一根同时触发时止损优先。',
    '- 手续费按成交额双边各收一次（feePct 默认 0.05%）。',
    '',
    '【程序里还有这些，但和回测无关（不要写进规格）】',
    '- 画线工具、Bar Replay、4 图分屏、资金流页、多空战场、自选列表、数据源节点切换。',
    '  用户提到时按背景理解，不要臆造对应字段。',
  ].join('\n');
}
