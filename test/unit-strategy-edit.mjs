/* 策略单「手工干预」单测：改加仓价 / 改金额 / 标记已触发 / 撤销 / 改止盈价。
 *
 * 覆盖点：
 *   - 校验硬约束（加仓价 < 上次买入价 与 现价、相邻档单调、资金、止盈 >= 含费保本价）
 *   - 校验失败必须「一个字节都不改」（事务回滚）
 *   - 手工触发 → 持仓/资金/止盈价联动；撤销 → 完全还原
 *   - 自动成交不可撤销
 *   - 手工改价在后续成交后仍然生效（按层号保存），新一轮清空
 *
 * 跑法：node test/unit-strategy-edit.mjs
 */
import {
  createOrder, advanceOrder,
  editAddOrder, resetAddOrder, markAddFilled, unfillManualAdd,
  editTakeProfit, resetTakeProfit, validateAddEdit,
  addExtraOrder, removeExtraOrder, validateExtraAdd, reflowOrders,
  deleteAddOrder, restoreAddOrder, orderStats, orderLines, orderCycles,
  sellProfitableLayer, layerSellQuote,
} from '../src/js/strategyLive.js';
import { strategyDefaults, breakEvenPrice, layerAmount } from '../src/js/strategies.js';


const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const P = (over = {}) => Object.assign(strategyDefaults('martingale'), over);
const snap = (o) => JSON.stringify(o);
const adds = (o) => o.orders.filter((x) => x.kind === 'add').sort((a, b) => a.layer - b.layer);
const byLayer = (o, layer) => adds(o).find((x) => x.layer === layer);
const tp = (o) => o.orders.find((x) => x.kind === 'tp');

const bar = (c, i = 0) => ({ t: 1700000000 + i * 3600, o: c, h: c, l: c, c, v: 1 });
/** 在 100 建单：1 层持仓 @100，加仓2..6 = 97/94.09/91.27/88.53/85.87，止盈 = 保本×1.02 */
const fresh = (over = {}) => createOrder({
  bars: [bar(100)], price: 100, budget: 1e7, params: P({ feePct: 0.1, ...over }),
});

/* ------------------------------------------------------------ 改价 */
{
  const o = fresh();
  const before = adds(o).map((x) => x.price);
  const r = editAddOrder(o, 2, { price: 96 });
  ok('改价成功：第 2 档变成 96，标记 manual', r.ok && near(byLayer(o, 2).price, 96)
    && byLayer(o, 2).manual === true, JSON.stringify(r));
  ok('只动被改的那一档，其他档不变',
    near(adds(o)[1].price, before[1]) && near(adds(o)[4].price, before[4]),
    adds(o).map((x) => +x.price.toFixed(3)).join(','));
  ok('改加仓价不影响止盈价（持仓没变）', !tp(o).manual
    && near(tp(o).price, 100 * (1 + 0.001) / (1 - 0.001) * 1.02));

  const m = editAddOrder(o, 2, { amount: 500 });
  ok('改金额成功', m.ok && near(byLayer(o, 2).amount, 500), JSON.stringify(m));

  const rs = resetAddOrder(o, 2);
  ok('恢复默认：回到阶梯价 97、金额按 layerAmount', rs.ok
    && near(byLayer(o, 2).price, 97) && near(byLayer(o, 2).amount, 2000)
    && byLayer(o, 2).manual === false);
  ok('没有改过的层撤销时报错', resetAddOrder(o, 3).ok === false);
}

/* ------------------------------------------------------- 校验拒绝 */
{
  const o = fresh();
  const s0 = snap(o);

  const cases = [
    ['加仓价 >= 上次买入价', editAddOrder(o, 2, { price: 100 })],
    ['加仓价 >= 现价', editAddOrder(o, 2, { price: 100.5 })],
    ['加仓价为 0', editAddOrder(o, 2, { price: 0 })],
    ['加仓价为 NaN', editAddOrder(o, 2, { price: 'abc' })],
    ['金额小于 1', editAddOrder(o, 2, { amount: 0.5 })],
    ['金额超过可用资金', editAddOrder(o, 2, { amount: 1e12 })],
    ['档位乱序（第 4 档高于第 3 档）', editAddOrder(o, 4, { price: 95 })],
  ];
  const allRejected = cases.every(([, r]) => r.ok === false && r.errors.length >= 1);
  ok('7 类非法输入全部被拒并给出原因', allRejected,
    cases.map(([n, r]) => `${n}→${r.ok ? 'PASS!' : r.errors[0]}`).join(' | '));
  ok('校验失败后状态一字节都没变（事务回滚）', snap(o) === s0);
  ok('validateAddEdit 只返回错误、不改状态', (() => {
    const s1 = snap(o);
    const errs = validateAddEdit(o, 2, { price: 120 });
    return errs.length > 0 && snap(o) === s1;
  })());
  const stopped = fresh();
  stopped.status = 'stopped';
  ok('已停止的单不能改', editAddOrder(stopped, 2, { price: 96 }).ok === false);
  const flat = fresh();
  flat.position = null;
  flat.orders = [];
  ok('空仓时没有加仓单可改', editAddOrder(flat, 2, { price: 96 }).ok === false);
}

/* ------------------------------------------- 标记已触发 / 撤销 */
{
  const o = fresh();
  const before = { cash: o.cash, qty: o.position.qty, layers: o.position.layers.length, tp: tp(o).price };
  const r = markAddFilled(o, 2);
  ok('标记已触发：按挂单价 97 成交、持仓 2 层', r.ok
    && o.position.layers.length === 2 && near(o.fills[o.fills.length - 1].price, 97)
    && o.fills[o.fills.length - 1].manualFill === true, JSON.stringify(r));
  ok('资金按成交额+手续费扣减', near(o.cash, before.cash - 2000 * 1.001));
  ok('止盈价跟着持仓重算（不再等于首单时的价）', !near(tp(o).price, before.tp)
    && near(tp(o).price, breakEvenPrice(o.position.cost, o.position.fees, o.position.qty, 0.001) * 1.02),
    `${before.tp} → ${tp(o).price}`);
  ok('成交后该层从挂单列表消失，下一档补上', !byLayer(o, 2) && !!byLayer(o, 3));

  const statsAfter = orderStats(o, 97);
  ok('统计同步：持仓 2 层、成本 3000（含买入手续费 3）', statsAfter.openLayers === 2
    && near(statsAfter.positionCost, 3003, 1e-9), String(statsAfter.positionCost));

  const back = unfillManualAdd(o, 2);
  ok('撤销手工触发：持仓/资金/成交/止盈价全部还原', back.ok
    && o.position.layers.length === before.layers
    && near(o.cash, before.cash) && near(tp(o).price, before.tp)
    && o.fills.length === 1 && near(byLayer(o, 2).price, 97),
    `layers=${o.position.layers.length} cash=${o.cash}`);
  ok('撤销后仍可再次手工触发（可反复）', markAddFilled(o, 2).ok === true
    && o.position.layers.length === 2);

  const o2 = fresh();
  advanceOrder(o2, [bar(100, 0), bar(96, 1)]);        // 96 触发第 2 档（自动成交）
  ok('自动成交的层不能被撤销', unfillManualAdd(o2, 2).ok === false);
  ok('自动成交也没有 manualFill 标记',
    o2.fills.filter((f) => f.type === 'buy').every((f) => f.manualFill !== true));

  const o3 = fresh();
  o3.lastPrice = 90;                                  // 现价跌到 90：第 2 档 97 还没触发
  ok('挂单价高于现价时不许标记已触发', markAddFilled(o3, 2).ok === false
    && o3.position.layers.length === 1);
  ok('挂单价低于现价的那一档可以标记（第 6 档 85.87 < 90）',
    markAddFilled(o3, 6).ok === true && o3.position.layers.length === 2);
}

/* --------------------------------------------- 止盈单联动 / 校验 */
{
  const o = fresh();
  const be = breakEvenPrice(o.position.cost, o.position.fees, o.position.qty, 0.001);
  const s0 = snap(o);
  ok('止盈价低于含费保本价被拒（会亏损）', editTakeProfit(o, be * 0.99).ok === false && snap(o) === s0);
  ok('止盈价为 0 被拒', editTakeProfit(o, 0).ok === false);

  const r1 = editTakeProfit(o, 110);
  ok('改成 110 成功并标记 manual', r1.ok && near(tp(o).price, 110) && tp(o).manual === true);
  const r2 = resetTakeProfit(o);
  ok('恢复策略止盈价', r2.ok && near(tp(o).price, be * 1.02) && !tp(o).manual);
  ok('没有手工改过时撤销报错', resetTakeProfit(o).ok === false);

  // 手工止盈价遇持仓变化必须失效（保本价变了，否则可能卖亏）
  editTakeProfit(o, 110);
  markAddFilled(o, 2);
  ok('补仓后手工止盈价自动失效、回到策略价', o.tpOverride === null
    && near(tp(o).price, breakEvenPrice(o.position.cost, o.position.fees, o.position.qty, 0.001) * 1.02),
    String(o.tpOverride));
}

/* ------------------------------------- 改价在后续成交后仍生效（增量兼容） */
{
  const o = fresh();
  editAddOrder(o, 3, { price: 93 });                 // 第 3 档改到 93
  advanceOrder(o, [bar(100, 0), bar(96, 1)]);        // 96 触发第 2 档（97）
  ok('第 2 档自动成交后，第 3 档仍保持手工价 93',
    o.position.layers.length === 2 && near(byLayer(o, 3).price, 93)
    && byLayer(o, 3).manual === true,
    adds(o).map((x) => `L${x.layer}@${+x.price.toFixed(2)}`).join(','));
  // 阶梯始终按「上次买入价 × (1−跌幅)^k」重算，k 是相对当前层数；
  // 第 3 档被手工改成 93 不影响第 4 档的阶梯价（97×0.97²=91.27），且仍然单调递减。
  ok('第 4 档按新锚点(97)重算阶梯价 91.27', near(byLayer(o, 4).price, 97 * 0.97 ** 2),
    String(byLayer(o, 4).price));

  // 手改第 3 档到 93 后，一根跌到 92 的 K 线应同时成交 97 与 93
  const o2 = fresh();
  editAddOrder(o2, 3, { price: 93 });
  advanceOrder(o2, [bar(100, 0), bar(92, 1)]);
  const prices = o2.fills.filter((f) => f.type === 'buy').map((f) => +f.price.toFixed(2));
  ok('手工价参与撮合：92 那根依次成交 97 / 93', prices.join(',') === '100,97,93',
    prices.join(','));

  // 新一轮清空上一轮的手工改价
  const o3 = fresh({ takeProfitPct: 1, cooldown: 0 });
  editAddOrder(o3, 5, { price: 80 });
  advanceOrder(o3, [bar(100, 0), bar(103, 1), bar(100, 2)]);   // 止盈后重开新轮
  ok('新一轮开始后手工改价全部作废（按参数重排阶梯）',
    o3.position && o3.position.cycle === 2 && !o3.overrides[5]
    && near(byLayer(o3, 5).price, 100 * 0.97 ** 4),
    JSON.stringify(o3.overrides));
}

/* -------------------------------------------------- 编辑后图表线 */
{
  const o = fresh();
  editAddOrder(o, 2, { price: 96, amount: 500 });
  const lines = orderLines(o);
  const line2 = lines.find((l) => l.layer === 2);
  ok('挂单线同步新价/新金额', near(line2.price, 96) && near(line2.amount, 500));
  ok('止盈线仍在（改加仓不影响止盈单）', lines.some((l) => l.kind === 'tp'));
}

/* ------------------------------------- 额外添加加仓单（本轮有效） */
{
  const o = fresh();
  const ladder = adds(o);
  const lowest = ladder[ladder.length - 1];
  const p1 = lowest.price * 0.99;

  const r1 = addExtraOrder(o, p1, 500);
  const extras = o.orders.filter((x) => x.extraId);
  ok('添加额外加仓单：接在最低一档下面、层号顺延', r1.ok && extras.length === 1
    && near(extras[0].price, p1) && extras[0].layer === lowest.layer + 1,
    JSON.stringify(r1));
  ok('额外加仓单挂在图上（orderLines 带 extraId）',
    orderLines(o).some((l) => l.extraId === o.extras[0].id));

  const s0 = JSON.stringify(o);
  ok('高于最低一档被拒（阶梯必须递减）',
    addExtraOrder(o, lowest.price * 0.995, 100).ok === false && JSON.stringify(o) === s0);
  ok('金额超过可用资金被拒', addExtraOrder(o, p1 * 0.9, 1e12).ok === false);
  ok('validateExtraAdd 只返回错误不改状态', (() => {
    const s1 = JSON.stringify(o);
    const errs = validateExtraAdd(o, lowest.price * 0.999, 100);
    return errs.length > 0 && JSON.stringify(o) === s1;
  })());

  // 改价写 extras 而不是 overrides
  const layer = extras[0].layer;
  const r2 = editAddOrder(o, layer, { price: p1 * 0.995, amount: 800 });
  ok('额外档改价/改额写进 extras，不污染 overrides', r2.ok
    && near(o.extras[0].price, p1 * 0.995) && near(o.extras[0].amount, 800)
    && Object.keys(o.overrides).length === 0 && !JSON.stringify(o.overrides).includes('price'));

  // 成交：计入持仓、从挂单列表移除
  const layerBefore = o.position.layers.length;
  advanceOrder(o, [bar(100, 0), bar(p1 * 0.9, 1)]);   // 深跌：额外档与自动档一起成交
  const extraFill = o.fills.filter((f) => f.type === 'buy' && f.layer === layer).pop();
  const wantExtra = p1 * 0.995;   // 上面改过价
  ok('额外档成交后计入持仓（按它自己的价格）并从本轮移除',
    !!extraFill && Math.abs(extraFill.price - wantExtra) < 1e-6
    && o.position.layers.length > layerBefore && o.extras.length === 0
    && !o.orders.some((x) => x.extraId),
    `layers=${o.position.layers.length} extras=${o.extras.length} price=${extraFill && extraFill.price}`);

  // 删除
  const o2 = fresh();
  const low2 = adds(o2)[adds(o2).length - 1];
  const r3 = addExtraOrder(o2, low2.price * 0.99, 300);
  const id = r3.ok ? o2.extras[0].id : null;
  const r4 = removeExtraOrder(o2, id);
  ok('删除额外加仓单后挂单恢复原样', r4.ok && o2.extras.length === 0
    && o2.orders.filter((x) => x.kind === 'add').length === adds(o2).length);
  ok('删除不存在的额外单报错', removeExtraOrder(o2, 'nope').ok === false);
  ok('resetAddOrder 对额外档 = 删除它', (() => {
    const o3 = fresh();
    const lo = adds(o3)[adds(o3).length - 1];
    addExtraOrder(o3, lo.price * 0.99, 300);
    const lv = o3.orders.filter((x) => x.extraId)[0].layer;
    const r = resetAddOrder(o3, lv);
    return r.ok && r.removed === true && o3.extras.length === 0;
  })());
}

/* ------------------- 止盈后：改过的/加过的都不带入下一轮 ------------------- */
{
  const o = fresh({ takeProfitPct: 1, cooldown: 0 });
  editAddOrder(o, 3, { price: 93 });                       // 改一档
  const lo = adds(o).filter((x) => x.layer !== 3)[3];
  addExtraOrder(o, lo.price * 0.97, 500);                  // 加一档
  const hadExtras = o.extras.length;
  const hadOverrides = Object.keys(o.overrides).length;

  advanceOrder(o, [bar(100, 0), bar(103, 1), bar(100, 2)]);  // 第 1 根止盈，第 2 根重开新轮
  ok('止盈后进入第 2 轮', o.position && o.position.cycle === 2 && o.cycles === 1,
    `cycle=${o.position && o.position.cycle}`);
  ok('上一轮的手工改价与额外加仓单全部清空', hadOverrides > 0 && hadExtras > 0
    && Object.keys(o.overrides).length === 0 && o.extras.length === 0,
    `overrides=${JSON.stringify(o.overrides)} extras=${o.extras.length}`);
  ok('新一轮挂单完全按参数阶梯（没有 93、没有额外档）',
    adds(o).every((x) => !x.extraId && Math.abs(x.price - 93) > 1e-9)
    && near(adds(o)[0].price, 100 * 0.97),
    adds(o).map((x) => `L${x.layer}@${+x.price.toFixed(2)}`).join(','));
}

/* ------------------------- 层号：唯一、连续、补仓后不跳变 ------------------------- */
{
  const seqOf = (o) => adds(o).map((x) => x.layer);
  const extrasOf = (o) => o.orders.filter((x) => x.extraId).map((x) => x.layer);
  const isContinuous = (o) => {
    const ls = seqOf(o);
    const base = o.position.layers.length + 1;
    return ls.every((v, i) => v === base + i);
  };

  const o = fresh();                                   // maxLayers=6 → 加仓2..6
  ok('初始挂单号 = 持仓层数+1 起连续', seqOf(o).join(',') === '2,3,4,5,6' && isContinuous(o),
    seqOf(o).join(','));

  const lowest = () => adds(o).sort((a, b) => b.price - a.price).pop();
  const A = addExtraOrder(o, lowest().price * 0.99, 300);
  const B = addExtraOrder(o, lowest().price * 0.99, 300);
  ok('新增两档：号接着 7、8，且整体仍连续',
    A.ok && B.ok && seqOf(o).join(',') === '2,3,4,5,6,7,8' && isContinuous(o),
    seqOf(o).join(','));
  ok('额外档也走同一套编号（不是另开的 26/27 大号）',
    extrasOf(o).join(',') === '7,8', extrasOf(o).join(','));

  // 改价（合法范围内）→ 号不变
  const lastExtra = adds(o).filter((x) => x.extraId).pop();
  const r1 = editAddOrder(o, lastExtra.layer, { price: lastExtra.price * 0.97, amount: 450 });
  ok('改价后号不变（仍 2..8 连续）', r1.ok && seqOf(o).join(',') === '2,3,4,5,6,7,8',
    seqOf(o).join(','));

  // 反复重排不漂移
  reflowOrders(o); reflowOrders(o);
  ok('反复重排号不漂移', seqOf(o).join(',') === '2,3,4,5,6,7,8', seqOf(o).join(','));

  // 补一档自动档（价格跌到最高一档，成交最小号 2）→ 剩 3..8，7/8 原位不变
  advanceOrder(o, [bar(100, 0), bar(adds(o)[0].price * 0.999, 1)]);
  ok('补仓后剩余号连续（3..8）且额外档仍是 7/8',
    seqOf(o).join(',') === '3,4,5,6,7,8' && extrasOf(o).join(',') === '7,8',
    `${seqOf(o).join(',')} / extras=${extrasOf(o).join(',')}`);

  // 额外档成交（只跌到额外档那一档）→ 号不重复、仍连续
  const o2 = fresh();
  addExtraOrder(o2, adds(o2).sort((a, b) => b.price - a.price).pop().price * 0.99, 300);
  const extPrice = adds(o2).filter((x) => x.extraId)[0].price;
  advanceOrder(o2, [bar(100, 0), bar(extPrice * 0.999, 1)]);
  const ls = seqOf(o2);
  ok('额外档成交（买 7）后无重复号、无跳号',
    new Set(ls).size === ls.length && isContinuous(o2) && o2.extras.length === 0
    && o2.position.layers.length === 7, `${ls.join(',')} / layers=${o2.position.layers.length}`);

  // 同一张单再新增一档：号 = 现有最大号+1，且整体连续（用新单避免层数已满）
  const o3 = fresh();
  const beforeCount = adds(o3).length;
  const C = addExtraOrder(o3, adds(o3).sort((a, b) => b.price - a.price).pop().price * 0.99, 200);
  ok('再新增一档：号 = 现有最大号+1，且整体连续',
    C.ok && adds(o3).length === beforeCount + 1 && isContinuous(o3)
    && adds(o3)[adds(o3).length - 1].layer === adds(o3)[adds(o3).length - 2].layer + 1,
    seqOf(o3).join(','));

  // 满 24 档时明确拒绝
  const full = fresh({ maxLayers: 200 });
  const fLow = adds(full).sort((a, b) => a.price - b.price)[0];
  const fRes = addExtraOrder(full, fLow.price * 0.99, 300);
  ok('挂单已满 24 档时拒绝添加并给出可操作的原因',
    fRes.ok === false && /上限/.test((fRes.errors || []).join('')), JSON.stringify(fRes.errors));

  // 老数据：extras 带旧的绝对 layer 字段也不能影响新编号
  const legacy = fresh();
  const lLow = adds(legacy).sort((a, b) => b.price - a.price).pop();
  legacy.extras = [{ id: 'legacy1', layer: 26, price: lLow.price * 0.99, amount: 300 }];
  reflowOrders(legacy);
  ok('老数据（extras 残留 layer=26）按新规则重排为 7', extrasOf(legacy).join(',') === '7'
    && isContinuous(legacy), extrasOf(legacy).join(','));
}

/* ------------------- 手工成交深处一档：槽位不重排、不重复、不丢号 ------------------- */
{
  const o = fresh();
  const before = adds(o).map((x) => x.layer);
  ok('成交前槽位 2..6', before.join(',') === '2,3,4,5,6', before.join(','));
  const r = markAddFilled(o, 6);            // 跳过 2..5，直接把最深处标记成交
  const after = adds(o).map((x) => x.layer);
  const used = o.fills.filter((f) => f.type === 'buy').map((f) => f.layer);
  ok('手工成交深处一档后，剩余挂单仍是 2..5（不重排、不丢 2）',
    r.ok && after.join(',') === '2,3,4,5', `${r.ok} / ${after.join(',')}`);
  ok('已成交层号与剩余挂单层号没有重复',
    new Set([...used, ...after]).size === used.length + after.length,
    `used=${used.join(',')} pending=${after.join(',')}`);
  const back = unfillManualAdd(o, 6);
  ok('撤销手工成交后槽位恢复 2..6',
    back.ok && adds(o).map((x) => x.layer).join(',') === '2,3,4,5,6',
    adds(o).map((x) => x.layer).join(','));
}

/* --------- 挂单价格冻结：本轮任意一档成交，其余档价位/层号/位置一律不动 ---------
 * 回归背景：refreshOrders 曾用「上次买入价 ×(1−跌幅)^k」重推整条阶梯，
 * 只要成交的不是最浅档（例如把第 3/6 档标记「已触发」），锚点就跳到那个成交价，
 * 剩余挂单被整体重算下移。现在阶梯锚点固定为本轮首单价，第 N 档恒等于
 * 首单价×(1−跌幅)^(N−1)，成交只摘掉该层号。
 */
{
  const ladder = (o) => new Map(adds(o).map((x) => [x.layer, x.price]));
  const restUnchanged = (before, after, filled) => [...before]
    .filter(([l]) => l !== filled)
    .every(([l, p]) => Number.isFinite(after.get(l)) && near(after.get(l), p));
  const show = (m) => [...m].map(([l, p]) => `L${l}@${p.toFixed(2)}`).join(' ');

  // A：最浅档（第 2 档）成交
  {
    const o = fresh();
    const before = ladder(o);
    const r = markAddFilled(o, 2);
    ok('标记第 2 档已触发：3..6 档价格一分不变',
      r.ok && restUnchanged(before, ladder(o), 2), show(ladder(o)));
  }

  // B：面板的「改价 + 勾选已触发」组合操作
  {
    const o = fresh();
    const before = ladder(o);
    editAddOrder(o, 3, { price: 93 });
    const r = markAddFilled(o, 3);
    const after = ladder(o);
    ok('改第 3 档为 93 再标记已触发：2/4/5/6 档仍是 97/91.27/88.53/85.87',
      r.ok && restUnchanged(before, after, 3) && !after.has(3),
      `${show(before)} → ${show(after)}`);
  }

  // C：跳档手工成交最深处一档
  {
    const o = fresh();
    o.lastPrice = 90;
    const before = ladder(o);
    const r = markAddFilled(o, 6);
    const after = ladder(o);
    ok('手工把最深的第 6 档标记成交：2..5 档价格完全不变（不再整体下移）',
      r.ok && restUnchanged(before, after, 6)
      && near(after.get(2), 97) && near(after.get(5), 100 * 0.97 ** 4),
      `${show(before)} → ${show(after)}`);
    const back = unfillManualAdd(o, 6);
    ok('撤销手工成交后整条阶梯逐档还原（含价格）',
      back.ok && before.size === ladder(o).size
      && [...before].every(([l, p]) => near(ladder(o).get(l), p)), show(ladder(o)));
  }

  // D：自动成交也不能动其余档
  {
    const o = fresh();
    const before = ladder(o);
    advanceOrder(o, [bar(100, 0), bar(96, 1)]);
    ok('第 2 档自动成交后，3..6 档价格不变', restUnchanged(before, ladder(o), 2),
      show(ladder(o)));
  }

  // E：其它档的手工改价，在别的档成交后仍保持原值
  {
    const o = fresh();
    editAddOrder(o, 4, { price: 90 });
    const before = ladder(o);
    markAddFilled(o, 2);
    ok('第 2 档成交后，手工改过的第 4 档仍是 90（比例锚定固定阶梯价）',
      near(ladder(o).get(4), 90) && byLayer(o, 4).manual === true
      && restUnchanged(before, ladder(o), 2), show(ladder(o)));
  }

  // F：层号 ↔ 参数层严格绑定（金额 / 跌幅都按层号取，与成交进度无关）
  {
    const prm = P({ feePct: 0.1 });
    const o = fresh({ feePct: 0.1 });
    const anchor = o.position.anchorPrice;
    ok('每档价格 = 首单价×(1−跌幅)^(层号−1)，金额 = layerAmount(层号)',
      adds(o).every((x) => near(x.price, anchor * 0.97 ** (x.layer - 1))
        && near(x.amount, layerAmount(prm, x.layer))),
      adds(o).map((x) => `L${x.layer}@${x.price.toFixed(2)}/${x.amount}`).join(' '));
    markAddFilled(o, 4);
    ok('第 4 档成交后剩余档仍满足同一绑定关系',
      adds(o).every((x) => near(x.price, anchor * 0.97 ** (x.layer - 1))
        && near(x.amount, layerAmount(prm, x.layer))), show(ladder(o)));
  }

  // G：跳档后不能拿已经「越过」的浅层高价单补录假成交
  {
    const o = fresh({ maxLayers: 200 });
    o.lastPrice = 90;
    markAddFilled(o, 6);
    const before = ladder(o);
    const fillsBefore = o.fills.length;
    // 86 低于止盈价（本轮均价约 88）、又高于最深挂单 83.30：这根 K 线什么都不该触发。
    // 用它会同时暴露「浅层高价单被误吃」和「止盈误触发」两类回归。
    advanceOrder(o, [bar(100, 0), bar(86, 1)]);
    ok('跳档成交后浅层 2..5 仍挂在原价位，且不会被下一根 K 线高价误吃',
      o.fills.length === fillsBefore && near(ladder(o).get(2), 97)
      && near(ladder(o).get(5), 100 * 0.97 ** 4)
      && restUnchanged(before, ladder(o), -1), `fills ${fillsBefore}→${o.fills.length}`);
  }

  // H：老存档没有 anchorPrice 也能按首单价续上
  {
    const o = fresh();
    const before = ladder(o);
    delete o.position.anchorPrice;
    reflowOrders(o);
    ok('老存档（无 anchorPrice）按 layers[0] 退回首单价，阶梯不漂移',
      [...before].every(([l, p]) => near(ladder(o).get(l), p)), show(ladder(o)));
  }
}

/* ----------- 额外添加的档：手工触发不能重复挂出，撤销要还原 ----------- */
{
  const o = fresh();
  const low = adds(o)[adds(o).length - 1].price;
  addExtraOrder(o, low * 0.99, 300);
  const ex = o.orders.find((x) => x.extraId);
  const before = new Map(adds(o).map((x) => [x.layer, x.price]));
  const r = markAddFilled(o, ex.layer);
  ok('额外档手工触发后从本轮移除（不会重复挂出），其余档价格不变',
    r.ok && o.extras.length === 0 && !o.orders.some((x) => x.extraId)
    && [...before].filter(([l]) => l !== ex.layer).every(([l, p]) => {
      const now = o.orders.find((x) => x.layer === l);
      return now && near(now.price, p);
    }), `extras=${o.extras.length} adds=${adds(o).map((x) => x.layer).join(',')}`);
  const back = unfillManualAdd(o, ex.layer);
  const restored = o.orders.find((x) => x.extraId);
  ok('撤销后额外档按原层号 / 原价位还原',
    back.ok && o.extras.length === 1 && !!restored
    && restored.layer === ex.layer && near(restored.price, ex.price),
    restored ? `L${restored.layer}@${restored.price.toFixed(2)}` : 'none');
}

/* ---------- 本轮槽位冻结：手工「已触发」不能在列表最底下补出新档 ----------
 * 回归背景：refreshOrders 曾把上限写成 `持仓层数 + MAX_VISIBLE_LEVELS`，
 * 每成交一层上限就 +1，于是手工标记一档已触发，底部就凭空多一张更深的加仓单。
 * 现在 position.maxSlot 建仓时定死，只有自动撮合 fillAdd 才 +1。
 */
{
  const big = () => fresh({ maxLayers: 200 });
  const cap = (o) => Math.max(...adds(o).map((x) => x.layer));
  const lowest = (o) => adds(o)[adds(o).length - 1].price;

  const o = big();
  const n0 = adds(o).length;
  const cap0 = cap(o);
  const low0 = lowest(o);
  ok('200 层参数下创建后预挂 24 档、最大层号 25', n0 === 24 && cap0 === 25,
    `${n0} 档 / 最大 ${cap0}`);

  const r1 = markAddFilled(o, 3);
  ok('手工标记第 3 档已触发：档数只少 1，最大层号与最低价都不变',
    r1.ok && adds(o).length === n0 - 1 && cap(o) === cap0 && near(lowest(o), low0),
    `${adds(o).length} 档 / 最大 ${cap(o)} / 底价 ${lowest(o).toFixed(2)}`);

  const r2 = markAddFilled(o, 5);
  ok('连续手工标记多档：槽位上限始终不涨、底部不追加',
    r2.ok && adds(o).length === n0 - 2 && cap(o) === cap0 && near(lowest(o), low0),
    `${adds(o).length} 档 / 最大 ${cap(o)}`);

  const back = unfillManualAdd(o, 5);
  ok('撤销后恢复一档，仍不补出新档',
    back.ok && adds(o).length === n0 - 1 && cap(o) === cap0 && near(lowest(o), low0),
    `${adds(o).length} 档 / 最大 ${cap(o)}`);

  // 自动撮合必须保留向深处续档的能力（200 层参数 + 回测/实盘逐笔一致）
  const a = big();
  advanceOrder(a, [bar(100, 0), bar(adds(a)[0].price * 0.999, 1)]);
  ok('自动成交仍向深处续一档（不影响 parity / 200 层）',
    cap(a) === cap0 + 1 && adds(a).length === n0 && !near(lowest(a), low0),
    `${adds(a).length} 档 / 最大 ${cap(a)} / 底价 ${lowest(a).toFixed(2)}`);

  // 额外添加的档，层号也不该被手工成交推着走
  const o3 = fresh();
  addExtraOrder(o3, adds(o3)[adds(o3).length - 1].price * 0.99, 300);
  const exLayer = o3.orders.find((x) => x.extraId).layer;
  markAddFilled(o3, 3);
  ok('手工成交后额外加仓单的层号保持不变',
    o3.orders.find((x) => x.extraId).layer === exLayer, `L${exLayer}`);
}

/* ---------------- 删除加仓挂单（撤单）／恢复 ----------------
 * 删除只作用于「未成交」的挂单：不动持仓 / 资金 / 成交记录，占住原槽位不重排、
 * 不往深处补新档；删掉的档在本轮留空，下一轮按参数恢复。
 */
{
  const o = fresh();
  const before = adds(o).map((x) => ({ layer: x.layer, price: x.price }));
  const cash0 = o.cash;
  const fills0 = o.fills.length;
  const layers0 = o.position.layers.length;
  const cap0 = Math.max(...before.map((x) => x.layer));
  const r = deleteAddOrder(o, 3);
  ok('删除第 3 档：挂单少 1，其余档价位与层号都不变、底部不补新档',
    r.ok && adds(o).length === before.length - 1 && !byLayer(o, 3)
    && before.filter((x) => x.layer !== 3).every((x) => {
      const y = byLayer(o, x.layer);
      return y && near(y.price, x.price);
    })
    && Math.max(...adds(o).map((x) => x.layer)) === cap0 && o.removedLayers.includes(3),
    adds(o).map((x) => `L${x.layer}@${x.price.toFixed(2)}`).join(' '));
  ok('删除不动持仓 / 资金 / 成交记录',
    o.cash === cash0 && o.fills.length === fills0 && o.position.layers.length === layers0);
  reflowOrders(o); reflowOrders(o);
  ok('反复重排也不会把删掉的档挂回来', !byLayer(o, 3) && o.removedLayers.includes(3));

  const s1 = JSON.stringify(o);
  ok('已成交 / 不存在的层不能删，失败后状态一字节不变',
    deleteAddOrder(o, 3).ok === false && deleteAddOrder(o, 1).ok === false
    && JSON.stringify(o) === s1);
  ok('止盈埋单不能删', deleteAddOrder(o, tp(o).layer || 0).ok === false);

  const back = restoreAddOrder(o, 3);
  ok('恢复：回到原层号与原阶梯价，removedLayers 清空该号',
    back.ok && !!byLayer(o, 3)
    && near(byLayer(o, 3).price, before.find((x) => x.layer === 3).price)
    && !o.removedLayers.includes(3), adds(o).map((x) => x.layer).join(','));
  ok('重复恢复报错', restoreAddOrder(o, 3).ok === false);

  // 手工改过价的档：删除时覆盖一起作废，恢复回到参数阶梯价
  const o2 = fresh();
  editAddOrder(o2, 4, { price: 90 });
  const r2 = deleteAddOrder(o2, 4);
  ok('删除手工改过的档：覆盖作废，恢复后是阶梯价 91.27',
    r2.ok && !o2.overrides[4] && restoreAddOrder(o2, 4).ok
    && near(byLayer(o2, 4).price, 100 * 0.97 ** 3) && byLayer(o2, 4).manual === false,
    String(byLayer(o2, 4) && byLayer(o2, 4).price));

  // 额外添加的档：删除后能按原 id / 原价位恢复，且不重排其它档
  const o3 = fresh();
  const lo3 = adds(o3)[adds(o3).length - 1].price;
  addExtraOrder(o3, lo3 * 0.99, 300);
  const ex = o3.orders.find((x) => x.extraId);
  const others = adds(o3).filter((x) => !x.extraId).map((x) => `${x.layer}:${x.price}`);
  const r3 = deleteAddOrder(o3, ex.layer);
  ok('删除额外添加的档：extras 清空、槽位留空、其余档不变',
    r3.ok && o3.extras.length === 0 && !o3.orders.some((x) => x.extraId)
    && o3.removedLayers.includes(ex.layer)
    && adds(o3).filter((x) => !x.extraId).map((x) => `${x.layer}:${x.price}`).join() === others.join(),
    `removed=${JSON.stringify(o3.removedLayers)} extras=${o3.extras.length}`);
  const back3 = restoreAddOrder(o3, ex.layer);
  const exBack = o3.orders.find((x) => x.extraId);
  ok('恢复额外档：原层号 / 原价位挂回，removedExtras 清空',
    back3.ok && !!exBack && exBack.layer === ex.layer && near(exBack.price, ex.price)
    && o3.removedExtras.length === 0 && !o3.removedLayers.includes(ex.layer),
    exBack ? `L${exBack.layer}@${exBack.price.toFixed(2)}` : 'none');

  // 删除后行情继续走，不能把删掉的档又撮合回来
  const o4 = fresh({ maxLayers: 30 });
  deleteAddOrder(o4, 2);
  advanceOrder(o4, [bar(100, 0), bar(90, 1), bar(80, 2)]);
  ok('删除后行情继续跌：被删的层号不会成交、也不会重挂',
    !o4.fills.some((f) => f.type === 'buy' && f.layer === 2)
    && !byLayer(o4, 2) && o4.removedLayers.includes(2),
    o4.fills.filter((f) => f.type === 'buy').map((f) => f.layer).join(','));

  // 跨轮清理
  const o5 = fresh({ takeProfitPct: 1, cooldown: 0 });
  deleteAddOrder(o5, 3);
  advanceOrder(o5, [bar(100, 0), bar(103, 1), bar(100, 2)]);
  ok('新一轮清空 removedLayers / removedExtras，按参数重新铺满',
    o5.position && o5.position.cycle === 2 && o5.removedLayers.length === 0
    && o5.removedExtras.length === 0 && !!byLayer(o5, 3),
    `cycle=${o5.position && o5.position.cycle} removed=${JSON.stringify(o5.removedLayers)}`);
}

/* ------------- 卖出已盈利的加仓单（分批止盈，本轮继续运行） -------------
 * 口径：按现价只平掉这一档的数量；持仓/均价/保本价同步减，其余层与全部挂单不动；
 * 不清 position、不重开轮；成交记 partial sell，历史成交里单列一条。
 */
{
  const setup = () => {
    const o = fresh();
    markAddFilled(o, 2);                 // L2@97 成交，当前持仓 2 层
    return o;
  };
  const o = setup();
  const beforeOrders = adds(o).map((x) => ({ layer: x.layer, price: x.price }));
  const cycle0 = o.position.cycle;
  const qty0 = o.position.qty;
  const cost0 = o.position.cost;
  const hist0 = orderCycles(o).length;
  o.lastPrice = 105;                    // 行情反弹，L2 已盈利
  const quote = layerSellQuote(o, 2);
  ok('报价：现价高于该档含费保本价，可卖且预计盈利 > 0',
    quote.sellable && quote.estPnl > 0 && Number.isFinite(quote.breakEven),
    JSON.stringify(quote));
  const cash0 = o.cash;
  const r = sellProfitableLayer(o, 2);
  ok('卖出成功：按现价成交并返回该层盈亏', r.ok && r.pnl > 0 && near(r.price, 105),
    JSON.stringify(r));
  ok('只减这一层：首单仍在、L2 已不在持仓，数量/成本同步减少',
    o.position.layers.length === 1 && o.position.layers[0].layer === 1
    && o.position.qty < qty0 && o.position.cost < cost0,
    `layers=${JSON.stringify(o.position.layers.map((x) => x.layer))}`);
  ok('资金按「成交额 − 卖出手续费」增加',
    near(o.cash, cash0 + r.qty * 105 * (1 - 0.001)), String(o.cash - cash0));
  ok('成交记录多一条 partial sell；cycle / cycles 不变（本轮继续跑）',
    o.fills.filter((f) => f.partial).length === 1
    && o.position.cycle === cycle0 && o.cycles === 0,
    `cycle=${o.position.cycle} cycles=${o.cycles}`);
  const hist = orderCycles(o);
  ok('历史成交多一轮，且当前轮仍是「持仓中」而非已平仓',
    hist.length === hist0 + 1 && hist.some((x) => x.partial && x.layer === 2)
    && hist.some((x) => !x.partial && x.closed === false),
    hist.map((x) => `${x.cycle}:${x.partial ? 'partial' : (x.closed ? 'closed' : 'open')}`).join(','));
  ok('其余挂单的价格与层号一分不变',
    beforeOrders.every((x) => {
      const y = byLayer(o, x.layer);
      return y && near(y.price, x.price);
    }), adds(o).map((x) => `L${x.layer}@${x.price.toFixed(2)}`).join(' '));
  ok('已实现盈亏计入这笔分批止盈', near(orderStats(o, 105).realizedPnl, r.pnl),
    String(orderStats(o, 105).realizedPnl));
  ok('卖出后该档释放槽位：按原阶梯价重新挂成「未成交」加仓单，不再是已卖成交行',
    !!byLayer(o, 2) && byLayer(o, 2).manual === false
    && near(byLayer(o, 2).price, 97)
    && !o.position.layers.some((x) => x.layer === 2),
    `orders=${adds(o).map((x) => `L${x.layer}@${x.price.toFixed(2)}`).join(' ')} held=${o.position.layers.map((x) => x.layer)}`);

  // 做 T：卖出 → 重挂 → 回落再成交 → 再卖出，槽位可反复使用
  const o5 = setup();
  o5.lastPrice = 105;
  const first = sellProfitableLayer(o5, 2);
  advanceOrder(o5, [bar(100, 0), bar(96, 1)]);
  o5.lastPrice = 105;
  const second = sellProfitableLayer(o5, 2);
  ok('做 T 可反复：卖出后回落到挂单价会重新成交，之后还能再卖',
    first.ok && second.ok && o5.position.layers.length === 1
    && o5.fills.filter((f) => f.partial).length === 2
    && !!byLayer(o5, 2) && near(byLayer(o5, 2).price, 97),
    `first=${first.ok} second=${second.ok} partial=${o5.fills.filter((f) => f.partial).length}`);

  const s1 = JSON.stringify(o);
  ok('重复卖同一层 / 卖首单 / 状态异常时拒绝且一字节不改',
    sellProfitableLayer(o, 2).ok === false
    && sellProfitableLayer(o, 1).ok === false
    && layerSellQuote(o, 2).sellable === false
    && JSON.stringify(o) === s1);

  // 未盈利不许卖（现价低于该档含费保本价）
  const o2 = setup();
  o2.lastPrice = 97.05;
  const q2 = layerSellQuote(o2, 2);
  ok('未盈利时报价不可卖，卖出被拒且状态不变',
    !q2.sellable && /未盈利|保本价/.test(q2.reason)
    && sellProfitableLayer(o2, 2).ok === false
    && o2.position.layers.length === 2, JSON.stringify(q2));

  // 分批止盈后整轮止盈仍然正常工作
  const o3 = setup();
  o3.lastPrice = 105;
  sellProfitableLayer(o3, 2);
  advanceOrder(o3, [bar(100, 0), bar(110, 1)]);
  ok('分批止盈后本轮仍能被整轮止盈平掉，历史成交出现已平仓轮',
    o3.cycles === 1 && o3.fills.some((f) => f.type === 'sell' && !f.partial)
    && orderCycles(o3).some((x) => !x.partial && x.closed),
    `cycles=${o3.cycles} sells=${o3.fills.filter((f) => f.type === 'sell').length}`);

  // 手工止盈价在持仓变化后失效（否则可能卖在亏损位）
  const o4 = setup();
  editTakeProfit(o4, 105);
  o4.lastPrice = 105;
  sellProfitableLayer(o4, 2);
  ok('卖出后手工止盈价自动失效、回到策略价', o4.tpOverride === null,
    String(o4.tpOverride));
}

/* --------- 卖出报价必须用实时价：策略「自动成交」的加仓单也要能卖 ---------
 * 自动成交发生在下跌那根 K 线，order.lastPrice 会一直停在那个低点；
 * 行情反弹后界面实时价已涨，若仍按 lastPrice 判盈利，这些档就永远没有卖出按钮。
 */
{
  const o = fresh();
  advanceOrder(o, [bar(100, 0), bar(96, 1)]);     // L2 自动成交
  const auto = o.fills.find((f) => f.type === 'buy' && f.layer === 2);
  ok('第 2 档是策略自动成交（非手工标记）', !!auto && auto.manualFill !== true
    && near(o.lastPrice, 96), `lastPrice=${o.lastPrice}`);
  const qLow = layerSellQuote(o, 2);
  ok('只按 order.lastPrice 会误判「未盈利」（这正是按钮消失的原因）',
    !qLow.sellable && !!qLow.reason, JSON.stringify(qLow));
  const qLive = layerSellQuote(o, 2, { price: 105 });
  ok('传入实时价 105：自动成交的这一档可卖、预计盈利 > 0',
    qLive.sellable && qLive.estPnl > 0 && near(qLive.price, 105), JSON.stringify(qLive));
  const bad = sellProfitableLayer(o, 2, { price: 97.05 });
  ok('报价与成交同价：低于含费保本价卖出被拒，状态不变',
    bad.ok === false && o.position.layers.length === 2, JSON.stringify(bad));
  const r = sellProfitableLayer(o, 2, { price: 105 });
  ok('自动成交的加仓单卖出成功：成交价＝实时价，本轮继续运行',
    r.ok && near(r.price, 105) && o.position.layers.length === 1
    && o.fills.some((f) => f.partial && f.layer === 2)
    && o.position.cycle === 1 && o.cycles === 0, JSON.stringify(r));
  ok('卖出后该档释放槽位、回到未成交挂单',
    !!byLayer(o, 2) && near(byLayer(o, 2).price, 97)
    && !o.position.layers.some((x) => x.layer === 2));
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
