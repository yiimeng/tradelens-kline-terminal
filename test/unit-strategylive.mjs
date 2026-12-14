/* 模拟盘策略单状态机单测。
 *
 * 手算口径（strategyLive.js 注释）：收盘价越过挂单价触发、按挂单价成交、
 * 同根止盈优先、资金不足撤加仓单、lastTime 增量推进。
 * 跑法：node test/unit-strategylive.mjs
 */
import {
  createOrder as makeOrder, advanceOrder, stopOrder, orderStats, orderLines, orderView,
  renumberOrders, orderCycles,
} from '../src/js/strategyLive.js';
import {
  strategyDefaults, layerAmount, breakEvenPrice, takeProfitPrice, MAX_VISIBLE_LEVELS,
} from '../src/js/strategies.js';

/* 单测里的 createOrder 保留「历史回放」语义：先按第一根开首单，再逐根推进。
 * 产品里 createOrder 已改为「只按当前价立即成交首单」（见下方新断言）。 */
const createOrder = (opts = {}) => {
  const bars = Array.isArray(opts.bars) ? opts.bars : [];
  const o = makeOrder(Object.assign({}, opts, { bars: bars.slice(0, 1) }));
  if (bars.length > 1) advanceOrder(o, bars);
  return o;
};

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const bar = (c, i = 0) => ({ t: 1700000000 + i * 60, o: c, h: c, l: c, c, v: 1 });
const barsOf = (closes) => closes.map((c, i) => bar(c, i));
const P = (over = {}) => Object.assign(strategyDefaults('martingale'), over);
const ZERO = P({ feePct: 0, cooldown: 0, maxLayers: 6 });
const adds = (o) => o.orders.filter((x) => x.kind === 'add');
const tps = (o) => o.orders.filter((x) => x.kind === 'tp');

/* ---------------------------------------------- 创建：首单 + 两条常驻挂单 */
{
  const o = createOrder({ bars: barsOf([100]), params: ZERO, budget: 100000, symbol: 'BTCUSDT', interval: '1h' });
  ok('创建单：1 笔买入、按收盘价开首单',
    o.fills.length === 1 && o.fills[0].type === 'buy' && near(o.fills[0].price, 100)
    && near(o.fills[0].qty, 10) && o.fills[0].layer === 1,
    JSON.stringify(o.fills[0]));
  ok('创建单：剩余 5 档加仓单全部预挂，价位逐档递减 3%',
    adds(o).length === 5 && near(adds(o)[0].price, 97) && near(adds(o)[0].amount, 2000)
    && adds(o)[0].layer === 2 && near(adds(o)[4].price, 100 * 0.97 ** 5)
    && adds(o)[4].pending === true && adds(o)[0].pending === false,
    JSON.stringify(adds(o).map((x) => [x.layer, x.price, x.pending])));
  ok('创建单：埋单挂在均价上方 2%',
    tps(o).length === 1 && near(tps(o)[0].price, 102), JSON.stringify(tps(o)));
  ok('创建单：资金扣掉首单、游标记到最后一根',
    near(o.cash, 99000) && o.lastTime === barsOf([100])[0].t && o.status === 'running');
  const lines = orderLines(o);
  ok('挂单转绘图数据：5 条未成交加仓档 + 1 条埋单，每条都有横线',
    lines.length === 6 && lines.filter((l) => l.kind === 'add').length === 5
    && near(lines[0].price, 97) && lines[5].kind === 'tp' && near(lines[5].price, 102)
    && lines[1].pending === true, JSON.stringify(lines.map((l) => l.kind)));
  ok('模拟盘视图标记 mode=live（绘制层据此不画轮内斜/虚线）',
    orderView(o).mode === 'live' && orderView(o).marks.length === 1);
  const o2 = createOrder({ bars: barsOf([100]), params: ZERO, no: 2, name: '激进 #2', color: '#8e5cf7' });
  ok('多单区分：编号 / 名称 / 专属色透传到挂单线',
    o2.no === 2 && o2.name === '激进 #2' && orderView(o2).orderNo === 2
    && orderLines(o2).every((l) => l.orderNo === 2 && l.color === '#8e5cf7'),
    JSON.stringify(orderLines(o2)[0]));
}

/* ------------------------------------------------ 加仓触发：按挂单价成交 */
{
  // 第 1 根收 96，跌破加仓单 97 → 按 97 成交 2000，均价 = 3000 / (10 + 2000/97)
  const o = createOrder({ bars: barsOf([100, 96]), params: ZERO, budget: 100000 });
  const qty = 10 + 2000 / 97;
  const avg = 3000 / qty;
  ok('加仓：两笔买入，第二笔按挂单价 97 成交',
    o.fills.length === 2 && o.fills[1].type === 'buy' && near(o.fills[1].price, 97)
    && near(o.fills[1].amount, 2000) && o.fills[1].layer === 2,
    JSON.stringify(o.fills.map((f) => [f.price, f.amount, f.layer])));
  ok('加仓：持仓均价 = 总投入 / 总数量', near(o.position.avg, avg), `${o.position.avg} vs ${avg}`);
  ok('加仓后重挂：剩余 4 档仍在挂，首档 94.09（=97×0.97）、金额 4000',
    adds(o).length === 4 && near(adds(o)[0].price, 97 * 0.97)
    && near(adds(o)[0].amount, 4000) && adds(o)[0].layer === 3);
  ok('加仓后埋单随新均价上移', tps(o).length === 1 && near(tps(o)[0].price, avg * 1.02));
  ok('加仓：资金扣 3000，不透支', near(o.cash, 97000));
}

/* --------------------------------------------- 止盈：按埋单价成交 + 冷却 */
{
  // 第 1 根收 103，越过埋单 102 → 按 102 卖出 10 个，pnl = 10×102 − 1000 = 20
  const o = createOrder({ bars: barsOf([100, 103]), params: ZERO, budget: 100000 });
  ok('止盈：两笔成交、第二笔按埋单价 102', o.fills.length === 2
    && o.fills[1].type === 'sell' && near(o.fills[1].price, 102),
  JSON.stringify(o.fills.map((f) => [f.type, f.price])));
  ok('止盈盈亏手算 = 20', near(o.fills[1].pnl, 20) && near(o.realizedPnl, 20));
  ok('止盈后：空仓、挂单清空、资金回笼',
    o.position === null && o.orders.length === 0 && near(o.cash, 100020));
  ok('轮次/胜率统计', o.cycles === 1 && o.wins === 1 && o.cycle === 1);

  // cooldown=1：平仓于 i=1，i=2 跳过，i=3 才重开首单
  const c = createOrder({ bars: barsOf([100, 103, 100, 103]), params: P({ feePct: 0, cooldown: 1 }) });
  const buys = c.fills.filter((f) => f.type === 'buy').map((f) => f.i);
  ok('平仓冷却 1 根后才开新一轮', buys.join(',') === '0,3', JSON.stringify(buys));
}

/* ---------------------------------------------------------- 模拟资金约束 */
{
  // 预算只够首单：加仓需 2000，现金 0 → 撤加仓单，埋单继续挂
  const o = createOrder({ bars: barsOf([100, 96]), params: P({ feePct: 0 }), budget: 1000 });
  ok('资金不足：加仓单撤销、埋单保留',
    adds(o).length === 0 && tps(o).length === 1 && o.fills.length === 1,
    JSON.stringify(o.orders.map((x) => x.kind)));
  ok('资金不足：现金不为负、有事记事件',
    near(o.cash, 0) && o.events.some((e) => e.text.includes('资金不足')),
    JSON.stringify(o.events));
  ok('首单都开不出时不产生任何成交',
    createOrder({ bars: barsOf([100]), params: P({ baseOrder: 2000 }), budget: 1000 }).fills.length === 0);
}

/* ------------------------------------------- 跳空一次穿多档 / 未触发档仍挂 */
{
  // 首单@100，档位 97 / 94.09 / 91.2673 / 88.5293 / 85.8734；第 1 根直接收 90，
  // 应依次成交前三档，剩下两档继续挂着（图上仍要有横线）
  const o = createOrder({ bars: barsOf([100, 90]), params: ZERO, budget: 100000 });
  const buyPrices = o.fills.filter((f) => f.type === 'buy').map((f) => f.price);
  ok('跳空：按价位从高到低逐档按挂单价成交',
    buyPrices.length === 4 && near(buyPrices[1], 97)
    && near(buyPrices[2], 100 * 0.97 ** 2) && near(buyPrices[3], 100 * 0.97 ** 3),
    JSON.stringify(buyPrices));
  ok('跳空后：没触发的加仓单仍挂在图上',
    adds(o).length === 2 && near(adds(o)[0].price, 100 * 0.97 ** 4)
    && near(adds(o)[1].price, 100 * 0.97 ** 5),
    JSON.stringify(adds(o).map((x) => x.price)));
}

/* --------------------------------------------------------------- 手续费 */
{
  const o = createOrder({ bars: barsOf([100, 103]), params: P({ feePct: 0.1, cooldown: 0 }), budget: 100000 });
  // 止盈价 = 含费保本价×1.02 ≈ 102.2042；卖出净额 = (cost+买入费)×1.02 = 1021.02
  // pnl = 1021.02 − 1000 − 1 = 20.02；现金 = 100000 − 1001 + 1021.02
  ok('双边手续费扣进盈亏（止盈必盈）', near(o.realizedPnl, 20.02, 1e-9), String(o.realizedPnl));
  ok('现金 = 预算 − 1001 + 1021.02', near(o.cash, 100020.02, 1e-9), String(o.cash));
  ok('实盘止盈挂单价 = 含费保本价 ×(1+止盈%)',
    near(tps(createOrder({ bars: barsOf([100]), params: P({ feePct: 0.1, cooldown: 0 }) }))[0].price,
      breakEvenPrice(1000, 1, 10, 0.001) * 1.02));
}

/* ------------------------------------------------- 增量推进 / 序列化恢复 */
{
  const b1 = barsOf([100]);
  const o = createOrder({ bars: b1, params: ZERO, id: 'so_test' });
  const b2 = barsOf([100, 96, 90, 105]);
  const r = advanceOrder(o, b2);
  ok('增量推进：只处理 lastTime 之后的新 K 线',
    r.changed && o.fills.length >= 2 && o.lastTime === b2[b2.length - 1].t,
    `fills=${o.fills.length} lastTime=${o.lastTime}`);
  const before = o.fills.length;
  ok('重复推进不重复成交', advanceOrder(o, b2).changed === false && o.fills.length === before);
  const restored = JSON.parse(JSON.stringify(o));
  const b3 = barsOf([100, 96, 90, 105, 108]);
  const r2 = advanceOrder(restored, b3);
  ok('JSON 序列化恢复后可继续推进', r2.changed && restored.fills.length >= o.fills.length,
    `restored=${restored.fills.length}`);
}

/* --------------------------------------------------------------- 停止单 */
{
  const o = createOrder({ bars: barsOf([100]), params: ZERO });
  stopOrder(o);
  ok('停止：状态与挂单清空', o.status === 'stopped' && o.orders.length === 0);
  const n = o.fills.length;
  advanceOrder(o, barsOf([100, 96, 105]));
  ok('停止后新行情不再产生成交', o.fills.length === n);
}

/* --------------------------------------------------- 层数上限 / 脏 K 线 */
{
  const o = createOrder({ bars: barsOf([100, 96, 90, 80]), params: P({ feePct: 0, maxLayers: 2 }) });
  ok('最大层数用尽后不再挂加仓单',
    o.position.layers.length === 2 && adds(o).length === 0 && tps(o).length === 1,
    `layers=${o.position.layers.length}`);
  const dirty = [bar(100, 0), { t: 1700000060, o: 0, h: 0, l: 0, c: NaN, v: 1 }, bar(96, 2)];
  const d = createOrder({ bars: dirty, params: ZERO });
  ok('脏 K 线跳过、游标照走、后续正常触发',
    d.fills.length === 2 && d.lastTime === dirty[2].t, `fills=${d.fills.length}`);
}

/* ------------------------------------------------------------- 统计口径 */
{
  const o = createOrder({ bars: barsOf([100, 96]), params: ZERO, budget: 100000 });
  const s = orderStats(o, 90);
  const qty = 10 + 2000 / 97;
  ok('权益 = 现金 + 持仓市值', near(s.equity, 97000 + qty * 90), String(s.equity));
  ok('浮动盈亏 = 市值 − 成本', near(s.floating, qty * 90 - 3000), String(s.floating));
  ok('统计：持仓 2 层、均价、买入 2 次',
    s.openLayers === 2 && near(s.avg, 3000 / qty) && s.buyCount === 2 && s.sellCount === 0);
  ok('ROI 相对初始模拟资金', near(s.roi, (s.floating / 100000) * 100));
}

/* --------------------- 加仓金额 / 200 层 / 含费止盈 --------------------- */
{
  const ap = { baseOrder: 1000, addOrder: 500, multiplier: 3 };
  const o = createOrder({ bars: barsOf([100]), params: P({ feePct: 0, addOrder: 500, multiplier: 3 }) });
  ok('实盘按加仓金额独立挂单：第2层 500、第3层 1500',
    near(layerAmount(ap, 2), 500) && near(adds(o)[0].amount, 500)
    && near(adds(o)[1].amount, 1500), JSON.stringify(adds(o).map((x) => x.amount)));
  ok('200 层时一次最多预挂 24 档（图不被撑爆）', (() => {
    const big = createOrder({ bars: barsOf([100]), params: P({ feePct: 0, maxLayers: 200 }), budget: 1e9 });
    return adds(big).length === MAX_VISIBLE_LEVELS && tps(big).length === 1;
  })(), `MAX=${MAX_VISIBLE_LEVELS}`);
  ok('成交一层后继续重挂后续档位（策略仍能跑满 200 层）', (() => {
    const big = createOrder({ bars: barsOf([100, 97]), params: P({ feePct: 0, maxLayers: 200 }), budget: 1e9 });
    return big.position.layers.length === 2 && adds(big).length === MAX_VISIBLE_LEVELS;
  })());
  ok('fee=0 时止盈价仍为均价×(1+止盈%)',
    near(tps(createOrder({ bars: barsOf([100]), params: ZERO }))[0].price, 102));
  ok('高费率时止盈价高于含费保本价', (() => {
    const hi = createOrder({ bars: barsOf([100]), params: P({ feePct: 5 }) });
    return tps(hi)[0].price > breakEvenPrice(1000, 50, 10, 0.05);
  })());
}

/* --------------------- 创建即按当前价成交首单（产品行为） --------------------- */
{
  const bars = barsOf([100, 96, 90, 105]);
  const o = makeOrder({ bars, params: ZERO, budget: 100000, price: 103.5 });
  ok('创建只在当前这一根开首单，不回放历史',
    o.fills.length === 1 && o.fills[0].type === 'buy' && o.fills[0].i === 3,
    JSON.stringify(o.fills.map((f) => [f.i, f.type, f.price])));
  ok('首单按传入的当前价成交', near(o.fills[0].price, 103.5));
  ok('新建单已实现盈亏为 0（没有止盈成交）',
    near(orderStats(o, 103.5).realizedPnl, 0) && o.cycles === 0);
  ok('新建单持仓 1 层、挂单为剩余加仓档 + 止盈',
    o.position.layers.length === 1 && adds(o).length === 5 && tps(o).length === 1,
    `layers=${o.position.layers.length} adds=${adds(o).length}`);
  ok('不传 price 时用最后一根收盘价',
    near(makeOrder({ bars, params: ZERO }).fills[0].price, 105));
  const nx = bars.concat([bar(108, 4)]);
  advanceOrder(o, nx);
  ok('创建后新 K 线继续按挂单推进（不重复处理历史）',
    o.fills.length >= 2 && o.lastTime === nx[4].t,
    `fills=${o.fills.length} lastTime=${o.lastTime}`);
  const s0 = orderStats(makeOrder({ bars, params: ZERO, price: 100 }), 90);
  ok('未实现 = 现价市值 − 已成交层成本；已实现仍为 0',
    near(s0.floating, 10 * 90 - 1000) && near(s0.realizedPnl, 0),
    `float=${s0.floating} realized=${s0.realizedPnl}`);
}

/* --------------------- 删除的单不占号 / 编号重排 --------------------- */
{
  const a = { id: 'a', no: 1, createdAt: 100, status: 'running' };
  const b = { id: 'b', no: 2, createdAt: 200, status: 'running' };
  const c = { id: 'c', no: 3, createdAt: 300, status: 'stopped' };
  const list = [a, c];                    // b 已删除
  const next = renumberOrders(list);
  ok('删除的策略不占号：现存单重排为 #1 / #2', a.no === 1 && c.no === 2 && next === 3,
    `${a.no},${c.no} next=${next}`);
  ok('按创建时间排序，原编号乱序也能纠正', (() => {
    const x = { no: 9, createdAt: 20 }, y = { no: 1, createdAt: 10 };
    const n = renumberOrders([x, y]);
    return y.no === 1 && x.no === 2 && n === 3;
  })());
  ok('空列表下一个编号为 1', renumberOrders([]) === 1);
  ok('重排时同步默认名称尾部的 #编号（删单后不再出现「#2 位叫 #3」）', (() => {
    const x = { id: 'x', no: 1, createdAt: 10, name: '马丁格尔 #1' };
    const y = { id: 'y', no: 3, createdAt: 30, name: '马丁格尔 #3' };
    renumberOrders([x, y]);
    return x.name === '马丁格尔 #1' && y.name === '马丁格尔 #2';
  })());
  ok('用户自定义名（不以 #数字 结尾）不被改写', (() => {
    const z = { id: 'z', no: 9, createdAt: 90, name: '我的激进策略' };
    renumberOrders([z]);
    return z.no === 1 && z.name === '我的激进策略';
  })());
}

/* --------------------- 历史轮次（从成交记录重建） --------------------- */
{
  // bars: 100 开首单 → 103 止盈（第 1 轮）→ 100 开新一轮，末根 96 加仓一层（第 2 轮未平）
  const o = createOrder({ bars: barsOf([100, 103, 100, 96]), params: ZERO, budget: 100000 });
  const cycles = orderCycles(o);
  ok('历史轮次：按 cycle 倒序，含未平仓轮',
    cycles.length === 2 && cycles[0].cycle === 2 && cycles[1].cycle === 1,
    JSON.stringify(cycles.map((c) => [c.cycle, c.layers, c.closed])));
  ok('已平仓轮：盈亏/平仓价/收益率齐全',
    cycles[1].closed && near(cycles[1].pnl, 20) && near(cycles[1].exitPrice, 102)
    && near(cycles[1].roi, 2), JSON.stringify(cycles[1]));
  ok('未平仓轮：没有盈亏与平仓价', !cycles[0].closed && cycles[0].pnl === null
    && cycles[0].exitPrice === null);
  ok('轮次均价 = 该轮总投入 / 总数量',
    near(cycles[1].avg, (cycles[1].cost) / (cycles[1].qty)));
}

/* ------------------- 盈亏价格：只用该单自己的价格 ------------------- */
{
  const o = createOrder({ bars: barsOf([100, 96]), params: ZERO, budget: 100000 });
  const qty = 10 + 2000 / 97;
  const s1 = orderStats(o, NaN);
  ok('orderStats：没传现价时回退到自己最后的 lastPrice（96）',
    near(s1.price, 96) && near(s1.floating, qty * 96 - 3000),
    `price=${s1.price} float=${s1.floating}`);
  const s2 = orderStats(o, 200);
  ok('orderStats：传入现价时以传入价为准', near(s2.price, 200));
}

/* --------------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
