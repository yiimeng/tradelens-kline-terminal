/* 加密资金流数据探针：在命令行验证三个上游源是否还活着。
 *
 * 跑法：node scripts/crypto-flow-probe.mjs [BTC|ETH|...]
 *
 * 源的选择见 src/js/cryptoflow.js 顶部注释 —— Binance fapi 与 OKX 在国内已完全不可达，
 * 这里全部改走 Gate 合约接口（contract_stats / contracts），和 App 里用的是同一套。
 */

const coin = (process.argv[2] || 'BTC').toUpperCase();
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) TradeLens/1.0';
const GATE_FUT = 'https://api.gateio.ws/api/v4/futures/usdt';

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

/* 1. 合约持仓：Gate contract_stats 的 open_interest_usd（1h 序列，25 根够算 24h 变化） */
async function openInterest(sym) {
  const rows = await getJson(`${GATE_FUT}/contract_stats?contract=${sym}_USDT&interval=1h&limit=25`);
  if (!Array.isArray(rows) || !rows.length) throw new Error('empty OI');
  const vals = rows.map((r) => +r.open_interest_usd).filter(Number.isFinite);
  const last = vals[vals.length - 1];
  const pick = (back) => vals[vals.length - 1 - back];
  return {
    now: last,
    chg1h: pick(1) ? last / pick(1) - 1 : null,
    chg24h: pick(24) ? last / pick(24) - 1 : null,
    source: 'Gate contract_stats open_interest_usd',
  };
}

/* 2. 资金费率：Gate contracts（含实际结算间隔与下次结算时间） */
async function funding(sym) {
  const c = await getJson(`${GATE_FUT}/contracts/${sym}_USDT`);
  const rate = parseFloat(c.funding_rate);
  if (!Number.isFinite(rate)) throw new Error('empty funding_rate');
  const intervalSec = +c.funding_interval > 0 ? +c.funding_interval : 28800;
  return {
    rate,
    intervalHours: intervalSec / 3600,
    annualized: rate * (86400 / intervalSec) * 365,
    nextSettle: +c.funding_next_apply ? +c.funding_next_apply * 1000 : null,
    markPrice: +c.mark_price,
    indexPrice: +c.index_price,
    source: 'Gate contracts funding_rate',
  };
}

/* 3. 爆仓：Gate contract_stats 的 long_liq_usd / short_liq_usd，累加最近 24 根 1h
 *
 * 这比抓「最近 100 笔强平单」靠谱：那边会被笔数上限截断，也没有按日聚合，
 * 累加 24 根小时统计才是真正的 24 小时口径。
 */
async function liquidation(sym) {
  const rows = await getJson(`${GATE_FUT}/contract_stats?contract=${sym}_USDT&interval=1h&limit=24`);
  if (!Array.isArray(rows) || !rows.length) throw new Error('empty liq stats');
  let longUsd = 0;
  let shortUsd = 0;
  for (const r of rows.slice(-24)) {
    if (Number.isFinite(+r.long_liq_usd)) longUsd += +r.long_liq_usd;
    if (Number.isFinite(+r.short_liq_usd)) shortUsd += +r.short_liq_usd;
  }
  const times = rows.map((r) => +r.time).filter(Number.isFinite);
  return {
    count: rows.length,
    totalUsd: longUsd + shortUsd,
    longUsd,
    shortUsd,
    spanHours: rows.length,
    newest: times.length ? new Date(Math.max(...times) * 1000).toISOString() : null,
    source: 'Gate contract_stats long/short_liq_usd',
  };
}

const usd = (v) => (v == null || Number.isNaN(v) ? '—'
  : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M`
    : `$${v.toFixed(0)}`);
const pct = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`);

(async () => {
  console.log(`\n== 加密资金流数据探针 · ${coin} · ${new Date().toISOString()} ==\n`);
  const tasks = [
    ['合约持仓', () => openInterest(coin)],
    ['资金费率', () => funding(coin)],
    ['爆仓数据', () => liquidation(coin)],
  ];
  for (const [label, fn] of tasks) {
    try {
      const r = await fn();
      console.log(`[OK] ${label}  (${r.source})`);
      if (label === '合约持仓') {
        console.log(`     当前持仓 ${usd(r.now)} | 1h ${pct(r.chg1h)} | 24h ${pct(r.chg24h)}`);
      } else if (label === '资金费率') {
        console.log(`     ${(r.rate * 100).toFixed(4)}% / ${r.intervalHours}h → 年化 ${pct(r.annualized)}`);
        console.log(`     标记价 ${r.markPrice} / 指数价 ${r.indexPrice}`);
        console.log(`     下次结算 ${r.nextSettle ? new Date(r.nextSettle).toISOString() : '—'}`);
      } else {
        console.log(`     ${r.spanHours} 小时合计 ${usd(r.totalUsd)}`
          + `（多 ${usd(r.longUsd)} / 空 ${usd(r.shortUsd)}）`);
        console.log(`     最新一根 ${r.newest}`);
      }
      console.log();
    } catch (e) {
      console.log(`[!!] ${label} 失败：${e.message}\n`);
    }
  }
})();
