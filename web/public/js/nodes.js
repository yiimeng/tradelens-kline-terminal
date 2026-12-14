/* 数据源节点清单（侧栏左下角「节点」菜单用）。
 *
 * 这里只描述「有哪些节点、在哪个地区、需要什么条件」，
 * 真正的取数还是走 feed.js 里的 PROVIDERS —— 新增节点时两边都要加。
 *
 * 几点实测（2026-11，本机国内直连）：
 *   · api.binance.com：TCP 能连、TLS 被重置；data-api.binance.vision 可达 → 主站内部已做候选切换
 *   · api.binance.us：CONNECT 隧道能建、TLS 握手被重置（SNI 阻断）→ 国内基本不可用
 *   · www.okx.com：时好时坏（今天 000），历史 K 线可用
 *   · api.gateio.ws / api.lbkex.com：可达
 */

export const NODES = [
  {
    id: 'binance',
    label: 'Binance 主站',
    host: 'api.binance.com',
    region: '海外',
    note: '主站被墙时自动切 .vision',
  },
  {
    id: 'binancevision',
    label: 'Binance Vision',
    host: 'data-api.binance.vision',
    region: '海外',
    note: '币安镜像域名，国内最稳的币安入口',
  },
  {
    id: 'binanceus',
    label: 'Binance US',
    host: 'api.binance.us',
    region: '海外',
    note: '美国站，接口与主站一致；国内多被 TLS 阻断',
  },
  {
    id: 'okx',
    label: 'OKX',
    host: 'www.okx.com',
    region: '海外',
    note: '单页 300 根，自动翻页取历史',
  },
  {
    id: 'gate',
    label: 'Gate',
    host: 'api.gateio.ws',
    region: '海外',
    note: '现货 + 合约统计',
  },
  {
    id: 'lbank',
    label: 'LBank',
    host: 'api.lbkex.com',
    region: '海外',
    note: '兜底源，仅现货、无 WS',
  },
  {
    id: 'infoway',
    label: 'Infoway',
    host: 'data.infoway.io',
    region: '海外',
    note: '加密 / A股 / 美股 / 指数；需 API Key，免费档 1 次/秒',
    needsKey: true,
    keyId: 'infoway',
    probeSymbol: 'BTCUSDT',
  },
];

export const nodeById = (id) => NODES.find((n) => n.id === id) || null;

/* ------------------------------------------------------------ 合约交易所
 * 永续的「数据源」就是交易所本身，和现货节点分开列：
 * 合约标的按后缀固定归属币安 U 本位（.P）。
 */
export const PERP_NODES = [
  {
    id: 'binancefut',
    label: '币安合约',
    host: 'fapi.binance.com',
    region: '海外',
    note: 'U 本位永续，fapi 专线（与现货节点无关）',
    probeSymbol: 'BTCUSDT.P',
  },
];

export const perpNodeById = (id) => PERP_NODES.find((n) => n.id === id) || null;

/* ------------------------------------------------------------ 股票数据源
 * 加密节点是「交易所」，股票节点是「行情接口供应商」。
 * 实测（2026-11-08，国内直连）：
 *   · 东财分钟线只留最近约 32 个交易日（美股 1h 实测 125 根），但日/周/月全历史
 *   · 同花顺 d.10jqka.com.cn/v6/line/<code>/<period>/all.js：
 *       A股/指数约 3 年（2948 根）、美股 usa_ 1498 根、港股 hk_HK0700 1254 根（都是 2026 年起）
 *   · 新浪 US_MinKService.getMinK：美股 5m~1h 固定 1023 根（约 7 个月）
 * 三个源都只替换分钟线取数，搜索/报价/日线以上由 feed.js 委托东财。
 * 例外：雅虎（yahoo）自己出日线及以下全周期，只有搜索/报价仍借东财。
 */
export const STOCK_NODES = [
  {
    id: 'eastmoney',
    label: '东方财富',
    host: 'push2his.eastmoney.com',
    region: '境内',
    note: '默认；日/周/月全历史，分钟线自动拼接长历史',
    markets: ['cn', 'hk', 'us', 'idx'],
    // 用 1h 探活：1d 会触发东财全量日线分页（几秒），1h 只是一次轻量请求
    probeTf: '1h',
    probeSymbols: { cn: '600519.SH', hk: '00700.HK', us: 'AAPL.US', idx: '000001.SH' },
  },
  {
    id: 'ths',
    label: '同花顺',
    host: 'd.10jqka.com.cn',
    region: '境内',
    note: '分钟线长历史：A股/指数约 3 年，美股/港股 2026 年起',
    markets: ['cn', 'hk', 'us', 'idx'],
    probeTf: '1h',
    probeSymbols: { cn: '600519.SH', hk: '00700.HK', us: 'AAPL.US', idx: '000001.SH' },
  },
  {
    id: 'sinaus',
    label: '新浪美股',
    host: 'stock.finance.sina.com.cn',
    region: '境内',
    note: '美股 5m~1h 约 7 个月；日线仍走东财',
    markets: ['us'],
    probeTf: '1h',
    probeSymbols: { us: 'AAPL.US' },
  },
  {
    id: 'infowaystock',
    label: 'Infoway',
    host: 'data.infoway.io',
    region: '海外',
    note: 'A股 / 港股 / 美股 / 指数；全周期，需 API Key（免费档 1 次/秒）',
    markets: ['cn', 'hk', 'us', 'idx'],
    needsKey: true,
    keyId: 'infoway',
    // 1d 只发一次请求；分钟线在免费档可能超出历史窗口，探活别用 1m
    probeTf: '1d',
    probeSymbols: { cn: '600519.SH', hk: '00700.HK', us: 'AAPL.US', idx: 'SPX.IDX' },
  },
  {
    id: 'yahoo',
    label: '雅虎财经',
    host: 'query1.finance.yahoo.com',
    region: '海外',
    note: 'A股(沪深)/港股/美股/指数，日线全历史；分钟线仅最近 30~60 天，北交所无数据',
    markets: ['cn', 'hk', 'us', 'idx'],
    // 1d 只发一次请求、1000+ 根；分钟线首屏要翻好几次，探活别用它
    probeTf: '1d',
    probeSymbols: { cn: '600519.SH', hk: '00700.HK', us: 'AAPL.US', idx: 'SPX.IDX' },
  },
];

export const stockNodesOf = (market) => STOCK_NODES.filter((n) => n.markets.includes(market));
export const stockNodeById = (id) => STOCK_NODES.find((n) => n.id === id) || null;

/* ------------------------------------------------------------ 外汇数据源
 * 实测（2026-11-08，境内直连）：
 *   · 东财外汇 push2his.eastmoney.com secid=119.* / 133.*：165 个货币对，
 *     1m/5m/15m/30m/60m/101/102/103 全部有数据，日线 7247 根可翻页
 *   · 新浪外汇 vip.stock.finance.sina.com.cn getDayKLine：1986 年起全历史日线，
 *     但没有可用的分钟线接口（getMinKline 需要 ticktime），所以分钟周期回落东财
 *   · 雅虎（query1.finance.yahoo.com v8/finance/chart）：EURUSD=X / JPY=X 全周期，
 *     机房/共享出口 IP 容易被 429，只当第三选择
 */
export const FX_NODES = [
  {
    id: 'forex',
    label: '东方财富外汇',
    host: 'push2his.eastmoney.com',
    region: '境内',
    note: '默认；165 个货币对，1m~1M 全周期 + 实时报价',
    markets: ['fx'],
    probeTf: '1d',
    probeSymbols: { fx: 'EURUSD.FX' },
  },
  {
    id: 'forexsina',
    label: '新浪外汇',
    host: 'vip.stock.finance.sina.com.cn',
    region: '境内',
    note: '日线 1986 年起；周/月由日线聚合，分钟线自动回落东财',
    markets: ['fx'],
    probeTf: '1d',
    probeSymbols: { fx: 'EURUSD.FX' },
  },
  {
    id: 'yahoofx',
    label: '雅虎外汇',
    host: 'query1.finance.yahoo.com',
    region: '海外',
    note: '全周期；分钟线仅最近 30~60 天，美元直盘写 JPY=X / CNY=X；机房 IP 常被限流',
    markets: ['fx'],
    probeTf: '1d',
    probeSymbols: { fx: 'EURUSD.FX' },
  },
];
export const fxNodesOf = (market) => FX_NODES.filter((n) => n.markets.includes(market));
export const fxNodeById = (id) => FX_NODES.find((n) => n.id === id) || null;

/** 把底层报错翻译成一句人话（原始信息太长的挂到 title 上） */
export function friendlyReason(msg) {
  const s = String(msg || '').trim();
  if (!s) return '不可用';
  if (/未授权|unauthor/i.test(s)) return '本机 IP 未授权';
  if (/401|api.?key/i.test(s)) return '需要 API Key';
  if (/429|418|限流|rate.?limit/i.test(s)) return '被限流';
  // 雅虎对超出保留期的分钟线区间直接 422（1m 只留 30 天、5m~30m 只留 60 天）
  if (/HTTP 422/.test(s)) return '区间超出保留期';
  if (/HTTP 0\b|Failed to fetch|ECONN|ENOTFOUND|SSL|handshake/i.test(s)) return '连不上（连接被阻断）';
  if (/超时|timeout/i.test(s)) return '超时';
  return s.length > 22 ? `${s.slice(0, 22)}…` : s;
}

/** 给 Promise 加超时（探测用：被墙的节点不该把菜单卡住） */
function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超时 ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/**
 * 探一个节点能不能出数据：要一根 1m K 线，返回耗时。
 * @param {object} provider feed.js 里 PROVIDERS[id]
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok:boolean, ms:number, reason?:string}>}
 */
export async function probeNode(provider, timeoutMs = 6000, symbol = 'BTCUSDT') {
  const t0 = Date.now();
  if (!provider || typeof provider.klines !== 'function') {
    return { ok: false, ms: 0, reason: '未接入' };
  }
  try {
    // 探活标的可由节点指定：币安合约认 BTCUSDT.P
    const bars = await withTimeout(provider.klines(symbol, '1m', 1, null), timeoutMs);
    const ms = Date.now() - t0;
    if (!bars || !bars.length) return { ok: false, ms, reason: '无数据返回' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, reason: String((e && e.message) || e).slice(0, 90) };
  }
}

/** 股票节点探活：用当前市场的代表标的 + 该源真正擅长的周期 */
export async function probeStockNode(node, provider, market, timeoutMs = 6000) {
  const t0 = Date.now();
  if (!provider || typeof provider.klines !== 'function') {
    return { ok: false, ms: 0, reason: '未接入' };
  }
  const symbol = (node.probeSymbols && (node.probeSymbols[market] || node.probeSymbols.cn)) || '600519.SH';
  const tf = node.probeTf || '1d';
  try {
    const bars = await withTimeout(provider.klines(symbol, tf, 2, null), timeoutMs);
    const ms = Date.now() - t0;
    if (!bars || !bars.length) return { ok: false, ms, reason: '无数据返回' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, reason: String((e && e.message) || e).slice(0, 90) };
  }
}
