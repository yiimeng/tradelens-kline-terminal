/* 马丁格尔策略引擎单测。
 *
 * 口径全部按 strategies.js 的注释手算复现：触发看收盘价、成交价取挂单价（限价单）、
 * 金额加倍补仓、含费保本价止盈、双边手续费、数据末尾持仓只报浮盈亏。
 * 与实盘引擎的一致性由 unit-strategy-parity.mjs 对拍守住。
 * 跑法：node test/unit-martingale.mjs
 */
import {
  STRATEGIES, STRATEGY_ORDER, runStrategy, runMartingale,
  strategyDefaults, normalizeStrategyParams,
  layerAmount, breakEvenPrice, takeProfitPrice, requiredCapital, MAX_VISIBLE_LEVELS,
} from '../src/js/strategies.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const bar = (c, i = 0) => ({ t: 1700000000 + i * 60, o: c, h: c, l: c, c, v: 1 });
const barsOf = (closes) => closes.map((c, i) => bar(c, i));
const P = (over = {}) => Object.assign(strategyDefaults('martingale'), over);
const buys = (r) => r.marks.filter((m) => m.type === 'buy');
const sells = (r) => r.marks.filter((m) => m.type === 'sell');

/* ------------------------------------------------------------ 注册表 */
{
  ok('注册表只有一个策略：martingale', STRATEGY_ORDER.length === 1 && STRATEGY_ORDER[0] === 'martingale'
    && !!STRATEGIES.martingale && STRATEGIES.martingale.params.length === 8);
  const d = strategyDefaults('martingale');
  ok('默认参数', d.baseOrder === 1000 && d.addOrder === 2000 && d.dropPct === 3 && d.multiplier === 2
    && d.takeProfitPct === 2 && d.maxLayers === 6 && near(d.feePct, 0.05) && d.cooldown === 1,
  JSON.stringify(d));
  const n = normalizeStrategyParams('martingale', { dropPct: NaN, multiplier: 999, maxLayers: -3, unknown: 1 });
  ok('参数归一化：NaN→默认、越界 clamp、未知键丢弃',
    n.dropPct === 3 && n.multiplier === 10 && n.maxLayers === 1 && !('unknown' in n),
    JSON.stringify(n));
  ok('未知策略回退到 martingale',
    normalizeStrategyParams('nope', {}).baseOrder === 1000 && runStrategy('nope', barsOf([100, 103]), P()).marks.length === 2);
}

/* ------------------------------------------- A: 一轮、无补仓、零手续费 */
{
  // 第 0 根 100 买入 1000 → qty=10；第 1 根收盘 103 >= 止盈挂单 102 → 按 102 成交
  // pnl = 10*102 - 1000 = 20；roi = 20/1000 = 2%（不给「收盘 103」的更优价，与实盘一致）
  const r = runMartingale(barsOf([100, 103]), P({ feePct: 0, cooldown: 0 }));
  ok('A/买卖点各 1 个且索引正确',
    r.marks.length === 2 && r.marks[0].type === 'buy' && r.marks[0].i === 0
    && r.marks[1].type === 'sell' && r.marks[1].i === 1,
    JSON.stringify(r.marks.map((m) => [m.i, m.type, m.price])));
  ok('A/首单数量 = 金额/收盘价', near(buys(r)[0].qty, 1000 / 100) && near(buys(r)[0].amount, 1000));
  ok('A/止盈成交价 = 挂单价 102、盈亏手算 = 20',
    near(sells(r)[0].price, 102) && near(sells(r)[0].pnl, 20) && near(r.stats.realizedPnl, 20),
    `price=${sells(r)[0].price} pnl=${r.stats.realizedPnl}`);
  ok('A/统计：1 轮全胜、投入 1000、收益率 2%',
    r.stats.cycles === 1 && r.stats.wins === 1 && r.stats.losses === 0
    && near(r.stats.winRate, 100) && near(r.stats.invested, 1000) && near(r.stats.roi, 2)
    && r.stats.maxLayers === 1 && r.stats.buyCount === 1 && r.stats.sellCount === 1,
    JSON.stringify(r.stats));
  ok('A/净值曲线与 bars 等长', r.equity.length === 2 && near(r.equity[1], 20), r.equity.join(','));
}

/* --------------------------------- B: 三层补仓（金额按 1/2/4 倍） */
{
  // drop=3%：100 → 97 (=100*0.97) → 94.09 (=97*0.97) 逐层触发
  // 金额 1000 / 2000 / 4000，cost=7000，qty=1000/100+2000/97+4000/94.09
  // avg=cost/qty；第 3 根收盘 100 >= avg*1.02 → 按挂单价 avg*1.02 全部卖出
  // pnl = qty×(avg×1.02) − cost = 7000×2% = 140
  const r = runMartingale(barsOf([100, 97, 94.09, 100]), P({ feePct: 0, cooldown: 0, maxLayers: 6 }));
  const bs = buys(r);
  const qty = 1000 / 100 + 2000 / 97 + 4000 / 94.09;
  const avg = 7000 / qty;
  ok('B/三层买点索引与层号', bs.length === 3 && bs.map((m) => m.i).join(',') === '0,1,2'
    && bs.map((m) => m.layer).join(',') === '1,2,3', JSON.stringify(bs.map((m) => [m.i, m.layer, m.price])));
  ok('B/补仓金额按倍数递增', bs.map((m) => m.amount).join(',') === '1000,2000,4000');
  ok('B/加权均价 = 总投入 / 总数量', near(bs[2].avg, avg) && near(r.cycles[0].avg, avg), `${bs[2].avg} vs ${avg}`);
  ok('B/止盈触发（收盘 100 >= 均价×1.02）', 100 >= avg * 1.02, `avg=${avg.toFixed(4)} target=${(avg * 1.02).toFixed(4)}`);
  ok('B/止盈成交价 = 均价×1.02，盈亏 = 成本×2%',
    near(sells(r)[0].price, avg * 1.02) && near(sells(r)[0].pnl, 140)
    && near(r.stats.realizedPnl, 140),
    `price=${sells(r)[0].price.toFixed(6)} pnl=${r.stats.realizedPnl.toFixed(4)}`);
  ok('B/最大层数 = 3、只平仓一次', r.stats.maxLayers === 3 && r.cycles.length === 1
    && r.cycles[0].layers === 3 && r.cycles[0].start === 0 && r.cycles[0].end === 3);
}

/* ------------------------------------------------ C: 最大层数用尽 */
{
  // 连续下跌，maxLayers=3：补到第 3 层后不再加仓，末尾留持仓
  const closes = [100, 97, 94.09, 91.2673, 88.5293];
  const r = runMartingale(barsOf(closes), P({ feePct: 0, maxLayers: 3 }));
  ok('C/最多只补到 3 层', buys(r).length === 3 && r.stats.maxLayers === 3,
    JSON.stringify(buys(r).map((m) => [m.i, m.layer])));
  ok('C/末尾持仓：未平仓、无卖出点', sells(r).length === 0 && r.cycles.length === 0
    && r.openCycle && r.openCycle.layers === 3 && r.stats.openLayers === 3);
  const qty = 1000 / 100 + 2000 / 97 + 4000 / 94.09;
  ok('C/浮动盈亏 = qty×末价 − 7000', near(r.openCycle.pnl, qty * 88.5293 - 7000),
    String(r.openCycle.pnl));
  ok('C/已实现盈亏只算平仓轮', near(r.stats.realizedPnl, 0) && r.stats.winRate === 0);
  ok('C/最大回撤为正（浮亏）', r.stats.maxDrawdown > 0 && r.equity.length === closes.length);
}

/* ------------------------------------------------------ D: 平仓冷却 */
{
  // cooldown=1：i=1 平仓 → nextStart=3，i=2 不开，i=3 重新开首单
  const r = runMartingale(barsOf([100, 103, 100, 103]), P({ feePct: 0, cooldown: 1 }));
  ok('D/冷却期内不开新轮，buy 落在 0 和 3',
    buys(r).map((m) => m.i).join(',') === '0,3', JSON.stringify(buys(r).map((m) => m.i)));
  ok('D/只完成 1 轮，末尾还有 1 层持仓',
    r.cycles.length === 1 && sells(r).length === 1 && r.stats.openLayers === 1);
  const r0 = runMartingale(barsOf([100, 103, 100, 103]), P({ feePct: 0, cooldown: 0 }));
  ok('D/冷却 0 时第 2 根就重开、第 3 根再止盈',
    buys(r0).map((m) => m.i).join(',') === '0,2' && r0.cycles.length === 2,
    JSON.stringify(buys(r0).map((m) => m.i)));
}

/* ------------------------------------------------------ E: 双边手续费 */
{
  // fee=0.1%：买入费 1.0；止盈挂单价 = 1001/(10×0.999)×1.02 = 102.2042042
  // 卖出净额 1022.042042 − 卖出费 1.022042 = 1021.02 = (1000+1)×1.02
  // pnl = (1000+1)×2% = 20.02，累计手续费 = 1 + 1.022042 = 2.022042
  const r = runMartingale(barsOf([100, 103]), P({ feePct: 0.1, cooldown: 0 }));
  ok('E/盈亏扣掉双边手续费 = 成本×止盈幅度', near(sells(r)[0].pnl, 20.02, 1e-6),
    String(sells(r)[0].pnl));
  ok('E/累计手续费 = 2.022042', near(r.stats.fees, 2.022042, 1e-6), String(r.stats.fees));
  // 旧口径 105 会误「止盈」并亏 52.5；新口径 105 < 含费保本价 110.5263，不应触发
  const l = runMartingale(barsOf([100, 105]), P({ feePct: 5, takeProfitPct: 5, cooldown: 0, maxLayers: 1 }));
  ok('E/低于含费保本价不止盈（不再「止盈却亏损」）',
    l.stats.cycles === 0 && sells(l).length === 0 && near(l.stats.realizedPnl, 0),
    `cycles=${l.stats.cycles} pnl=${l.stats.realizedPnl.toFixed(2)}`);
  const w = runMartingale(barsOf([100, 120]), P({ feePct: 5, takeProfitPct: 5, cooldown: 0, maxLayers: 1 }));
  ok('E/达到止盈价后扣掉双边手续费仍盈利', w.stats.cycles === 1 && w.stats.realizedPnl > 0,
    `pnl=${w.stats.realizedPnl.toFixed(2)}`);
}

/* ------------------------------------------------ 脏数据 / 空数据 */
{
  const empty = runStrategy('martingale', [], P());
  ok('空 bars 不抛错、结果为空', empty.marks.length === 0 && empty.stats.cycles === 0 && empty.stats.bars === 0);
  const one = runMartingale(barsOf([100]), P());
  ok('只有一根 K 线不交易', one.marks.length === 0 && one.stats.buyCount === 0);
  const dirty = [{ t: 1, o: 100, h: 100, l: 100, c: 100, v: 1 },
    { t: 2, o: 0, h: 0, l: 0, c: NaN, v: 1 },
    { t: 3, o: 103, h: 103, l: 103, c: 103, v: 1 }];
  const r = runMartingale(dirty, P({ feePct: 0, cooldown: 0 }));
  ok('脏 bar（c=NaN）跳过，不交易不崩',
    r.marks.length === 2 && r.marks[0].i === 0 && r.marks[1].i === 2 && near(r.stats.realizedPnl, 20),
    JSON.stringify(r.marks.map((m) => [m.i, m.type])));
  ok('信号索引/时间可与 chart.bars 对齐',
    r.marks.every((m) => m.t === dirty[m.i].t));
}

/* --------------------------------------------- 多轮统计 / 净值回撤 */
{
  // 两轮：100→103 止盈，冷却 0；100→103 再止盈
  const r = runMartingale(barsOf([100, 103, 100, 103]), P({ feePct: 0, cooldown: 0 }));
  ok('两轮全胜：轮数/胜率/累计盈亏',
    r.cycles.length === 2 && r.stats.wins === 2 && near(r.stats.winRate, 100)
    && near(r.stats.realizedPnl, 40) && near(r.stats.invested, 2000),
    JSON.stringify(r.cycles));
  ok('每轮 cycle 编号递增且买卖点归到对应轮',
    r.cycles[0].cycle === 1 && r.cycles[1].cycle === 2
    && r.marks.filter((m) => m.cycle === 2).length === 2);
  ok('净值曲线长度 = bars 长度', r.equity.length === 4);
}

/* --------------------- 止盈价 / 加仓金额 / 200 层上限 --------------------- */
{
  const be = breakEvenPrice(1000, 50, 10, 0.05);      // 1050 / (10 × 0.95) = 110.5263…
  ok('含费保本价手算 = (cost+买入费)/(数量×(1−费率))', near(be, 1050 / 9.5), String(be));
  ok('止盈价 = 保本价 ×(1+止盈%)', near(takeProfitPrice(1000, 50, 10, 0.05, 5), be * 1.05));
  ok('fee=0 时止盈价退化为均价×(1+止盈%)', near(takeProfitPrice(1000, 0, 10, 0, 2), 102));
  const ap = { baseOrder: 1000, addOrder: 500, multiplier: 3 };
  ok('加仓金额独立：第1层首单、第2层加仓金额、之后按倍数相乘',
    near(layerAmount(ap, 1), 1000) && near(layerAmount(ap, 2), 500)
    && near(layerAmount(ap, 3), 1500) && near(layerAmount(ap, 4), 4500),
    [1, 2, 3, 4].map((k) => layerAmount(ap, k)).join(','));
  ok('默认 addOrder=2000 时金额序列与原口径一致',
    [2, 3, 4].map((k) => layerAmount(strategyDefaults('martingale'), k)).join(',') === '2000,4000,8000');
  ok('最大层数上限 200 / 图上最多 24 档',
    STRATEGIES.martingale.params.find((x) => x.key === 'maxLayers').max === 200
    && MAX_VISIBLE_LEVELS === 24);
  const r2 = runMartingale(barsOf([100, 97, 94.09]), P({ feePct: 0, cooldown: 0, addOrder: 500, multiplier: 3 }));
  ok('回测按新金额公式逐层加仓',
    buys(r2).map((m) => m.amount).join(',') === '1000,500,1500',
    JSON.stringify(buys(r2).map((m) => m.amount)));
}

/* ------------------------------- 回测开始时间 ------------------------------- */
{
  const bars = barsOf([100, 97, 94.09, 100, 103, 100]);
  const z = P({ feePct: 0, cooldown: 0 });
  const all = runStrategy('martingale', bars, z, {});
  const from3 = runStrategy('martingale', bars, z, { startTime: bars[3].t });
  ok('开始时间：只处理该时间之后的 K 线，marks 索引仍为原始下标',
    from3.marks.length > 0 && from3.marks[0].i === 3
    && from3.marks.every((m) => m.i >= 3),
    JSON.stringify(from3.marks.map((m) => [m.i, m.type])));
  ok('开始时间：净值曲线仍与 bars 等长、barsUsed 正确',
    from3.equity.length === bars.length && from3.stats.barsUsed === 3,
    `${from3.equity.length}/${from3.stats.barsUsed}`);
  ok('留空 / 0 / 非法值都等于全量回测',
    from3.marks.length < all.marks.length
    && runStrategy('martingale', bars, z, { startTime: 0 }).marks.length === all.marks.length
    && runStrategy('martingale', bars, z, { startTime: NaN }).marks.length === all.marks.length);
  const future = runStrategy('martingale', bars, z, { startTime: bars[5].t + 99999 });
  ok('开始时间晚于全部数据：无信号、barsUsed=0、startTime=null',
    future.marks.length === 0 && future.stats.barsUsed === 0 && future.stats.startTime === null);
}

/* ------------------------------- 占用资金 ------------------------------- */
{
  const d = strategyDefaults('martingale');
  // 1000 + 2000 + 4000 + 8000 + 16000 + 32000 = 63000
  ok('占用资金：默认 6 层合计 63000，再乘(1+费率)',
    near(requiredCapital(Object.assign({}, d, { feePct: 0 })), 63000)
    && near(requiredCapital(d), 63000 * 1.0005), String(requiredCapital(d)));
  ok('占用资金：1 层＝首单；倍数 1 时按层数线性叠加',
    near(requiredCapital(Object.assign({}, d, { maxLayers: 1, feePct: 0 })), 1000)
    && near(requiredCapital(Object.assign({}, d, { multiplier: 1, feePct: 0 })), 1000 + 2000 * 5));
  ok('占用资金：200 层 × 10 倍仍在有限范围（不会误报溢出）',
    Number.isFinite(requiredCapital(Object.assign({}, d, { maxLayers: 200, multiplier: 10 }))));
  ok('占用资金：金额真溢出时返回 Infinity',
    requiredCapital({ baseOrder: 1e308, addOrder: 1e308, multiplier: 10, maxLayers: 200, feePct: 0 }) === Infinity);
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
