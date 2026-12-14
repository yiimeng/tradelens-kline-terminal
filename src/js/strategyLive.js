/* 模拟盘策略单：状态机（无 DOM、可 Node 单测）。
 *
 * 与 strategies.js（回测）的分工：
 *   - 回测：一次扫完历史，输出 marks/cycles，只用于「画线 + 标注点位」。
 *   - 模拟盘：一张「活」的策略单，持有模拟资金、持仓、常驻挂单（加仓单 / 埋单），
 *     随行情逐根推进；挂单一经刷新就一直挂在图上，成交后按新均价重挂。
 *
 * 口径：
 *   - 触发：只用已收盘 K 线的收盘价越过挂单价（无未来函数）。
 *   - 成交：限价挂单按「挂单价」成交（贴近埋单语义，与回测的收盘价成交刻意区分）。
 *   - 同一根 K 线止盈优先；触发价加 EPS 容差（百分比是二进制小数）。
 *   - 资金不足：撤掉该加仓单并记事件，绝不透支。
 *   - 增量推进靠 lastTime（秒），不用数组下标 —— 换数据源 / 前插历史都不会错位。
 *
 * 状态对象是可 JSON 序列化的普通对象；advanceOrder 原地推进并返回变更摘要。
 */
import {
  normalizeStrategyParams, layerAmount, breakEvenPrice, takeProfitPrice, MAX_VISIBLE_LEVELS,
} from './strategies.js';

const EPS = 1e-9;
/** 成交记录上限：只保留最近这么多笔，超出按「整轮」从最早开始丢（内存/序列化体积兜底） */
const MAX_FILLS = 400;
/** 同一个策略能开多张单：每张分配一个色，列表色条 / 叠加挂单线都靠它区分 */
export const ORDER_PALETTE = [
  '#2962ff', '#8e5cf7', '#00a5b5', '#d98000', '#c2185b', '#4c6ef5',
  '#6d4c41', '#00796b',
];
let seq = 0;
let extraSeq = 0;
const newExtraId = () => { extraSeq += 1; return `ex_${Date.now().toString(36)}_${extraSeq.toString(36)}`; };

export function newOrderId() {
  seq += 1;
  return `so_${Date.now().toString(36)}_${seq.toString(36)}`;
}

const feeRate = (o) => o.params.feePct / 100;

/** bars 按 t 升序；返回第一个 t > after 的下标，没有新 bar 时返回 -1 */
function firstIndexAfter(bars, after) {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= after) lo = mid + 1;
    else hi = mid;
  }
  return lo < bars.length ? lo : -1;
}

/**
 * 成交记录裁剪：只从最早的整轮开始丢，绝不把一轮拆成半轮
 * （orderCycles 按 cycle 分组，半轮会让「层数/均价/盈亏」算错）。
 * 丢掉多少轮记在 trimmedRounds，面板据此提示「更早 N 轮已折叠」。
 */
function trimFills(o) {
  if (o.fills.length <= MAX_FILLS) return;
  let drop = 0;
  while (o.fills.length - drop > MAX_FILLS) {
    const cyc = o.fills[drop].cycle;
    while (drop < o.fills.length && o.fills[drop].cycle === cyc) drop += 1;
  }
  if (drop <= 0) return;
  const rounds = new Set(o.fills.slice(0, drop).map((f) => f.cycle)).size;
  o.fills.splice(0, drop);
  o.trimmedRounds = (o.trimmedRounds || 0) + rounds;
}

function note(o, i, text, events) {
  const e = { i, text };
  o.events.push(e);
  if (o.events.length > 30) o.events.shift();
  events.push(e);
}

function buy(o, i, bar, price, layer, amount, meta = {}) {
  const fee = amount * feeRate(o);
  const qty = amount / price;
  if (!o.position) {
    o.cycle += 1;
    o.position = {
      cycle: o.cycle, startIndex: i, startTime: bar.t,
      qty: 0, cost: 0, fees: 0, avg: 0, layers: [],
      lastBuyPrice: price,
      // 本轮阶梯的固定锚点＝首单价。所有加仓档恒为 anchor×(1−跌幅)^(层号−1)，
      // 与「哪一档已成交」无关：成交只摘掉那一档，其余挂单价格/层号/位置一律不动。
      anchorPrice: price,
    };
    o.overrides = {};        // 新一轮：上一轮的手工改价全部作废
    o.extras = [];           // 额外添加的加仓单同样只属于上一轮
    o.removedLayers = [];    // 删掉的挂单槽位也只在本轮有效，新一轮按参数重新铺满
    o.removedExtras = [];    // 被删的额外加仓单快照，供「恢复」原样挂回
  }
  // 持仓一变，含费保本价就变，手工止盈价必须重新按策略算（否则可能卖在亏损位）
  o.tpOverride = null;
  const p = o.position;
  p.layers.push({ i, price, amount, layer });
  p.qty += qty;
  p.cost += amount;
  p.fees += fee;
  p.avg = p.cost / p.qty;                 // 不含手续费的加权均价
  p.lastBuyPrice = price;
  o.cash -= (amount + fee);
  o.fees += fee;
  o.fills.push({
    i, t: bar.t, type: 'buy', price, qty, amount, fee, layer,
    cycle: p.cycle, avg: p.avg, label: `买${layer}`,
    manualFill: meta.manual === true,        // 手工「已触发」产生的成交，可撤销
  });
  trimFills(o);
}

/**
 * 本轮阶梯锚点：首单价。老存档没有 anchorPrice 时退回 layers[0].price（首单永远在）。
 * 「层号 N ↔ 参数第 N 层」靠它绑定：价 = anchor×(1−跌幅)^(N−1)，金额 = layerAmount(N)。
 */
function anchorPriceOf(p) {
  if (!p) return NaN;
  if (Number.isFinite(p.anchorPrice) && p.anchorPrice > 0) return p.anchorPrice;
  const first = Array.isArray(p.layers) ? p.layers[0] : null;
  if (first && Number.isFinite(first.price) && first.price > 0) return first.price;
  return p.lastBuyPrice;
}

/** 每次持仓变化后重挂：把本轮**尚未成交**的槽位按固定阶梯价挂回去 + 一条止盈埋单 */
function refreshOrders(o, i) {
  o.orders = [];
  const p = o.position;
  if (!p) return;
  const prm = o.params;
  const maxLayers = Math.round(prm.maxLayers);
  const drop = prm.dropPct / 100;
  const anchor = anchorPriceOf(p);
  // 固定阶梯：第 N 档价格只由「层号 N + 本轮首单价」决定，与成交进度无关。
  // 以前用 lastBuyPrice×(1−跌幅)^k（k = 待挂序列里的第几个），一旦成交的不是最浅档，
  // 锚点就跳到那一档的成交价，剩余挂单被整体重算下移 —— 用户看到的「其他档价格会变」。
  const ladderPrice = (layer) => anchor * (1 - drop) ** (layer - 1);
  const ov = o.overrides || {};
  const extras = Array.isArray(o.extras) ? o.extras : [];

  // 本轮已经成交过的「层号」是**占用槽位**。以前只用 `持仓层数 + 位置` 推号，
  // 一旦用户把深处一档手工标记为已触发（跳过了前面的档），重排时就会重新发一个
  // 相同层号 → 两个「加仓6」、前面的 2 号凭空消失。现在：
  //   1) 从「本轮第一个未占用槽位」开始；2) 遇到占用槽位跳过但号继续递增；
  //   3) 层号即参数层：金额 layerAmount(层号)、覆盖 overrides[层号]。
  // 占用槽位 = **当前仍持仓**的层号。用 p.layers 而不是从 fills 重建，是因为
  // 「卖出已盈利的加仓单」会把那层平掉并释放槽位，让它按原阶梯价重新挂成未成交单；
  // 之后价格回落再成交，又会重新占用。fills 是历史流水，反映不了「已释放」。
  const filledSlots = new Set((Array.isArray(p.layers) ? p.layers : []).map((x) => x.layer));
  // 用户删掉的档也是「已占用的槽位」：号留空、不重排、不补挂，
  // 这样「第 N 层 ↔ 参数第 N 层」的绑定和其余档的位置都不受影响。
  const removedSlots = new Set(Array.isArray(o.removedLayers) ? o.removedLayers : []);
  const taken = (n) => filledSlots.has(n) || removedSlots.has(n);
  let seq = 2;                                   // 首单是第 1 层
  // 本轮允许挂到的最大层号，建仓时定死（老存档没有就按 1+24 兜底）。
  // 以前写成 `p.layers.length + MAX_VISIBLE_LEVELS`：每成交一层就 +1，于是用户手工
  // 标记一档「已触发」，列表最底下就凭空多出一档更深的加仓单。现在只有**自动撮合**
  // 在 fillAdd 里递增它（要跑满 200 层、且与回测逐笔一致），手工干预一律不扩展槽位。
  if (!Number.isFinite(p.maxSlot)) {
    p.maxSlot = Math.min(maxLayers, 1 + MAX_VISIBLE_LEVELS);
  }
  const maxAuto = Math.min(maxLayers, p.maxSlot);
  let prevPrice = Infinity;
  let emitted = 0;

  // 把本轮所有**未占用槽位**按「层号 N ↔ 参数第 N 层」一次性挂好：
  // 价 = anchor×(1−跌幅)^(N−1)，金额 = layerAmount(N)。成交只是往 filledSlots 里加号，
  // 不重新推价 —— 哪怕手工把最深处一档标记成交，前面的 2/3/4 号仍挂在原来的价位上。
  for (; emitted < MAX_VISIBLE_LEVELS; ) {
    while (taken(seq)) seq += 1;
    if (seq > maxAuto) break;
    let manual = ov[seq] || null;
    const natural = ladderPrice(seq);
    // 手工改价按「相对该层阶梯价的比例」保存（不存绝对价，锚点固定后比例天然稳定）。
    let price = natural;
    if (manual && Number.isFinite(manual.factor)) price = natural * manual.factor;
    else if (manual && Number.isFinite(manual.price)) price = manual.price;  // 老数据兼容
    if (manual && !(price < prevPrice - EPS && price < anchor - EPS)) {
      manual = null;                     // 覆盖已不合法（倒挂 / 高于首单价）：静默失效
      price = natural;
    }
    const amount = manual && Number.isFinite(manual.amount) ? manual.amount : layerAmount(prm, seq);
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(price) || price <= 0) break;
    if (!(price < prevPrice - EPS)) break;  // 阶梯必须递减，否则直接截断
    prevPrice = price;
    o.orders.push({
      kind: 'add', price, amount, layer: seq, createdAtIndex: i,
      step: seq - 1, natural,          // natural 供 editAddOrder 反算手工比例，避免重复推锚点
      pending: emitted > 0, manual: !!manual, label: `加仓${seq}`,
    });
    seq += 1;
    emitted += 1;
  }

  // 额外添加的加仓单：接在自动阶梯后面，同样跳过已占用的槽位
  const sortedExtras = extras.slice().sort((a, b) => b.price - a.price);
  let addCount = o.orders.filter((x) => x.kind === 'add').length;
  for (const ex of sortedExtras) {
    while (taken(seq)) seq += 1;
    if (addCount >= MAX_VISIBLE_LEVELS) break;
    if (!Number.isFinite(ex.price) || !Number.isFinite(ex.amount)) continue;
    // 只要求比当前最低一档更低：跳档手工成交后 lastBuyPrice 可能低于最低挂单价，
    // 再拿它当上界会误删合法的新增档。
    if (!(ex.price < prevPrice - EPS)) continue;
    o.orders.push({
      kind: 'add', price: ex.price, amount: ex.amount, layer: seq,
      createdAtIndex: i, pending: true, manual: true, extraId: ex.id,
      label: `加仓${seq}`,
    });
    prevPrice = ex.price;
    seq += 1;
    addCount += 1;
  }

  // 手工止盈价优先（改完必须仍 >= 含费保本价，由 editTakeProfit 校验）
  const manualTp = Number.isFinite(o.tpOverride) && o.tpOverride > 0 ? o.tpOverride : NaN;
  const tpPrice = Number.isFinite(manualTp)
    ? manualTp : takeProfitPrice(p.cost, p.fees, p.qty, feeRate(o), prm.takeProfitPct);
  if (Number.isFinite(tpPrice)) {
    o.orders.push({ kind: 'tp', price: tpPrice,
      qty: p.qty, createdAtIndex: i, manual: Number.isFinite(manualTp), label: '止盈' });
  }
}

function openBase(o, i, bar, price, events) {
  const amount = o.params.baseOrder;
  if (amount * (1 + feeRate(o)) > o.cash + EPS) {
    note(o, i, '资金不足，无法开出首单', events);
    return false;
  }
  buy(o, i, bar, price, 1, amount);
  refreshOrders(o, i);
  return true;
}

function fillAdd(o, i, bar, ord, events) {
  if (ord.amount * (1 + feeRate(o)) > o.cash + EPS) {
    // 撤掉加仓单，埋单继续挂着：资金不够就别再每层都试一次。
    // 同时把槽位标记为已撤销，否则下次 refreshOrders 会把它们重新挂出，
    // 形成「撤销 → 刷新复活 → 再次资金不足」的循环。
    const removedAdds = o.orders.filter((x) => x.kind === 'add');
    o.removedLayers = Array.from(new Set([
      ...(Array.isArray(o.removedLayers) ? o.removedLayers : []),
      ...removedAdds.map((x) => x.layer),
    ]));
    const removedIds = new Set(removedAdds.map((x) => x.extraId).filter(Boolean));
    if (removedIds.size) {
      const snapshots = (o.extras || [])
        .filter((x) => removedIds.has(x.id))
        .map((x) => Object.assign({ layer: removedAdds.find((a) => a.extraId === x.id).layer }, JSON.parse(JSON.stringify(x))));
      o.removedExtras = (o.removedExtras || []).concat(snapshots);
      o.extras = (o.extras || []).filter((x) => !removedIds.has(x.id));
    }
    o.orders = o.orders.filter((x) => x.kind !== 'add');
    note(o, i, `资金不足，${ord.label}单已撤销`, events);
    return;
  }
  buy(o, i, bar, ord.price, ord.layer, ord.amount);
  // 只有**自动撮合**才把本轮槽位向深处续一档：maxLayers=200 时能继续跑满，
  // 且与回测逐笔一致（parity）。手工「标记已触发」走 markAddFilled，不进这里，
  // 因此不会在列表最底下多挂一张新的加仓单。
  if (o.position) {
    const cap = Math.round(o.params.maxLayers);
    const cur = Number.isFinite(o.position.maxSlot)
      ? o.position.maxSlot : 1 + MAX_VISIBLE_LEVELS;
    o.position.maxSlot = Math.min(cap, cur + 1);
  }
  if (ord.extraId) {
    // 额外加仓单：成交后从本轮列表里移除（它不属于自动阶梯）
    o.extras = (o.extras || []).filter((x) => x.id !== ord.extraId);
  } else if (o.overrides) {
    delete o.overrides[ord.layer];                  // 该层覆盖已消费
  }
  refreshOrders(o, i);
}

function fillTakeProfit(o, i, bar, ord) {
  const p = o.position;
  if (!p) return;
  const gross = p.qty * ord.price;
  const fee = gross * feeRate(o);
  const pnl = gross - fee - p.cost - p.fees;
  o.cash += gross - fee;
  o.fees += fee;
  o.realizedPnl += pnl;
  o.cycles += 1;
  if (pnl > 0) o.wins += 1;
  o.fills.push({
    i, t: bar.t, type: 'sell', price: ord.price, qty: p.qty,
    amount: gross, fee, layer: 0, cycle: p.cycle, avg: p.avg,
    pnl, roi: p.cost > 0 ? (pnl / p.cost) * 100 : 0, label: '止盈',
  });
  trimFills(o);
  o.position = null;
  o.orders = [];
  // 本轮结束：手工改价 / 额外添加的加仓单 / 手工止盈价一律作废，
  // 下一轮完全按参数重新铺阶梯（否则「这一轮改过的单」会漏到下一轮）。
  o.overrides = {};
  o.extras = [];
  o.removedLayers = [];
  o.removedExtras = [];
  o.tpOverride = null;
  o.cooldown = 1 + Math.round(o.params.cooldown);
}

/**
 * 创建策略单：**立刻按当前价成交首单**，随后挂出剩余加仓档与止盈埋单。
 * 不回放历史 —— 新建的单是「从现在开始跑」的，已实现盈亏此时必然为 0。
 * 之后新 K 线由 advanceOrder 按 lastTime 增量推进。
 */
export function createOrder(opts = {}) {
  const budget = Math.max(1, Number(opts.budget) || 100000);
  const o = {
    id: opts.id || newOrderId(),
    symbol: opts.symbol || '',
    interval: opts.interval || '',
    createdAt: opts.now || Date.now(),
    no: Number.isFinite(opts.no) ? opts.no : 0,
    name: opts.name || '',
    color: opts.color || ORDER_PALETTE[0],
    status: 'running',
    params: normalizeStrategyParams('martingale', opts.params),
    budget,
    cash: budget,
    realizedPnl: 0,
    fees: 0,
    cycle: 0,
    cycles: 0,
    wins: 0,
    cooldown: 0,
    position: null,
    orders: [],
    overrides: {},          // { [layer]: { factor, amount } } 手工改过的加仓档
    extras: [],             // [{ id, price, amount }] 额外添加的加仓单（本轮有效）
    removedLayers: [],      // 本轮被用户删掉的挂单槽位（刷新不再挂出，成交记录不受影响）
    removedExtras: [],      // [{ layer, ...extra }] 被删的额外加仓单快照（恢复用）
    tpOverride: null,       // 手工止盈价；持仓变化后自动失效
    fills: [],
    lastIndex: -1,
    trimmedRounds: 0,
    lastTime: null,
    lastPrice: NaN,
    events: [],
  };
  const bars = Array.isArray(opts.bars) ? opts.bars : [];
  // 取最后一根有效 K 线作为「当前」，优先用调用方传入的实时价
  let lastIdx = -1;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const c = Number(bars[i] && bars[i].c);
    if (Number.isFinite(c) && c > 0) { lastIdx = i; break; }
  }
  // 一根有效 K 线都没有 → 拿不到成交价基线，返回 null 让调用方丢弃。
  // 以前返回一个 lastTime=null 的空单，下一帧 advanceOrder 会从下标 0
  // 重放全部历史，凭空多出一堆成交（审查 B1）。
  if (lastIdx < 0) return null;
  const bar = bars[lastIdx];
  const price = Number.isFinite(opts.price) && opts.price > 0 ? opts.price : bar.c;
  o.lastPrice = price;
  o.lastTime = Number.isFinite(bar.t) ? bar.t : null;
  o.lastIndex = lastIdx;
  const events = [];
  openBase(o, lastIdx, bar, price, events);
  for (const e of events) o.events.push(e);
  return o;
}

/** 增量推进：只处理 lastTime 之后的新 K 线；返回 { changed, events } */
export function advanceOrder(order, bars) {
  const list = Array.isArray(bars) ? bars : [];
  if (!list.length) return { changed: false, events: [] };
  // 没有基线（旧版持久化留下的空单 / 创建时无有效 K 线）绝不从下标 0 重放历史，
  // 直接不推进；要恢复这张单必须重新创建。
  if (!Number.isFinite(order.lastTime)) return { changed: false, events: [] };
  const start = firstIndexAfter(list, order.lastTime);
  if (start < 0) return { changed: false, events: [] };
  const events = [];
  for (let i = start; i < list.length; i += 1) {
    const bar = list[i];
    const price = Number(bar && bar.c);
    const t = Number(bar && bar.t);
    if (Number.isFinite(t)) { order.lastTime = t; order.lastIndex = i; }
    if (!Number.isFinite(price) || price <= 0) continue;   // 脏 K 线跳过，但游标照走
    order.lastPrice = price;
    if (order.status !== 'running') continue;

    if (order.cooldown > 0) order.cooldown -= 1;
    if (!order.position && order.cooldown === 0) openBase(order, i, bar, price, events);

    if (order.position) {
      const tp = order.orders.find((x) => x.kind === 'tp');
      if (tp && price >= tp.price - EPS) {
        fillTakeProfit(order, i, bar, tp);
      } else {
        // 跳空下跌可能一次穿过多档：按价位从高到低逐档成交，每成交一层重挂剩余档位。
        // 只撮合「比上次买入价更低」的档：手工把深处一档标记成交后，前面更浅的档仍按
        // 原位挂在图上（价格不变），但它们已高于现价，不能再按那个高价补录一笔假成交。
        for (let guard = 0; guard < 24; guard += 1) {
          const p = order.position;
          const lastBuy = p ? p.lastBuyPrice : Infinity;
          const next = order.orders.filter((x) => x.kind === 'add' && x.price < lastBuy - EPS)
            .sort((a, b) => b.price - a.price)[0];
          if (!next || price > next.price + EPS) break;
          fillAdd(order, i, bar, next, events);
          if (!order.orders.some((x) => x.kind === 'add')) break;   // 资金不足已撤单
        }
      }
    }
  }
  return { changed: true, events };
}

/** 停止：撤掉全部挂单、不再推进；持仓与已实现盈亏保留 */
export function stopOrder(order) {
  order.status = 'stopped';
  order.orders = [];
  return order;
}

/* ------------------------------------------- 手工干预（校验 + 事务回滚）
 *
 * 只允许改「还没成交」的东西：加仓单的价格/金额、止盈价，以及把某档手工标记成已触发。
 * 三条硬约束（风控）：
 *   1. 加仓价必须低于「上次买入价」和「现价」——否则那不是补仓，而是立刻追高；
 *   2. 相邻档位必须保持单调（价格从高到低），不然成交顺序会乱；
 *   3. 止盈价不得低于含费保本价，否则平仓即亏，与「止盈必盈」的口径冲突。
 * 所有修改都先做深拷贝快照，校验/计算抛错就原地写回快照（对象引用不变，
 * 因为面板与图表持有的都是同一个对象）。
 */

/** 组合操作（例如「先改价再标记已触发」）用：面板拿这两个做整体回滚 */
export const snapshotOrder = (o) => JSON.parse(JSON.stringify(o));
export function restoreOrderSnapshot(o, snap) { restoreOrder(o, snap); }

const cloneOrder = (o) => JSON.parse(JSON.stringify(o));
const editErr = (msg) => ({ ok: false, errors: [].concat(msg), rolledBack: true });
const round8 = (v) => Math.round(v * 1e8) / 1e8;

/** 把快照原地写回：保持对象引用不变，面板/图表不用重新绑定 */
function restoreOrder(order, snap) {
  for (const k of Object.keys(order)) delete order[k];
  Object.assign(order, snap);
}

const refreshAt = (order, fallbackIndex = 0) => {
  const i = Number.isFinite(order.lastIndex) && order.lastIndex >= 0 ? order.lastIndex : fallbackIndex;
  refreshOrders(order, i);
};

/** 该校验只返回错误列表，不改任何状态（面板可用来做输入时的即时提示） */
export function validateAddEdit(order, layer, patch = {}) {
  const errors = [];
  if (!order || order.status !== 'running') { errors.push('策略单已停止，不能修改'); return errors; }
  const p = order.position;
  if (!p) { errors.push('当前空仓，没有加仓单可改'); return errors; }
  const ord = (order.orders || []).find((x) => x.kind === 'add' && x.layer === layer);
  if (!ord) { errors.push(`第 ${layer} 层加仓单不存在`); return errors; }

  const price = patch.price === undefined ? ord.price : Number(patch.price);
  const amount = patch.amount === undefined ? ord.amount : Number(patch.amount);
  if (!Number.isFinite(price) || price <= 0) errors.push('加仓价必须是大于 0 的数字');
  if (!Number.isFinite(amount) || amount < 1) errors.push('挂单金额至少 1 USDT');
  if (Number.isFinite(amount) && amount > 1e12) errors.push('挂单金额过大');

  if (Number.isFinite(price)) {
    // 上界用本轮首单价，不用 lastBuyPrice：手工把深处一档标记成交后，
    // lastBuyPrice 会低于前面还没成交的浅层挂单价，拿它当上界会把那些档全部判成非法。
    const anchor = anchorPriceOf(p);
    if (Number.isFinite(anchor) && price >= anchor - EPS) {
      errors.push(`加仓价必须低于本轮首单价 ${anchor.toFixed(2)}`);
    }
    if (Number.isFinite(order.lastPrice) && price >= order.lastPrice - EPS) {
      errors.push(`加仓价必须低于现价 ${order.lastPrice.toFixed(2)}，否则会立刻成交`);
    }
  }

  // 相邻档位单调：价高→价低排列，新价必须落在上下两档之间
  const adds = (order.orders || []).filter((x) => x.kind === 'add')
    .slice().sort((a, b) => b.price - a.price);
  const at = adds.findIndex((x) => x.layer === layer);
  const above = at > 0 ? adds[at - 1] : null;
  const below = at >= 0 && at < adds.length - 1 ? adds[at + 1] : null;
  if (above && Number.isFinite(price) && !(price < above.price - EPS)) {
    errors.push(`必须低于「加仓${above.layer}」的 ${above.price.toFixed(2)}`);
  }
  if (below && Number.isFinite(price) && !(price > below.price + EPS)) {
    errors.push(`必须高于「加仓${below.layer}」的 ${below.price.toFixed(2)}`);
  }

  if (Number.isFinite(amount)) {
    const need = amount * (1 + feeRate(order));
    if (need > order.cash + EPS) {
      errors.push(`可用资金不足（需要 ${need.toFixed(2)}，可用 ${order.cash.toFixed(2)}）`);
    }
  }
  return errors;
}

/** 改某一档加仓单的价格/金额；成功返回 {ok:true}，失败不改任何状态 */
export function editAddOrder(order, layer, patch = {}) {
  const snap = cloneOrder(order);
  try {
    const errors = validateAddEdit(order, layer, patch);
    if (errors.length) return { ok: false, errors, rolledBack: false };
    const ord = order.orders.find((x) => x.kind === 'add' && x.layer === layer);
    const price = round8(patch.price === undefined ? ord.price : Number(patch.price));
    const amount = patch.amount === undefined ? ord.amount : Number(patch.amount);
    if (ord.extraId) {
      // 额外添加的加仓单：直接改它自己的记录（不进 overrides，避免和阶梯档混淆）
      order.extras = (order.extras || []).map((x) => (x.id === ord.extraId
        ? Object.assign({}, x, { price, amount }) : x));
    } else {
      // 只记「相对该层阶梯价的比例」。阶梯价快照在挂单的 natural 上（固定锚点推出来的），
      // 成交/撤销都不会改变它，比例也就永远稳定、刷新后价位完全一致。
      const p = order.position;
      const drop = (order.params.dropPct || 0) / 100;
      const anchor = anchorPriceOf(p);
      const natural = Number.isFinite(ord.natural) && ord.natural > 0
        ? ord.natural
        : (Number.isFinite(anchor) ? anchor * (1 - drop) ** (layer - 1) : ord.price);
      const factor = natural > 0 ? price / natural : 1;
      order.overrides = order.overrides || {};
      order.overrides[layer] = { factor, amount };
    }
    refreshAt(order);
    return { ok: true, layer, price, amount };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 撤销某一档的手工改价，回到按参数推出来的阶梯价 */
export function resetAddOrder(order, layer) {
  const snap = cloneOrder(order);
  try {
    const ord = (order.orders || []).find((x) => x.kind === 'add' && x.layer === layer);
    if (ord && ord.extraId) {
      // 额外添加的加仓单没有「默认价」可恢复，恢复动作就是删掉它
      order.extras = (order.extras || []).filter((x) => x.id !== ord.extraId);
      refreshAt(order);
      return { ok: true, layer, removed: true };
    }
    if (!order.overrides || !order.overrides[layer]) {
      return { ok: false, errors: ['这一层没有手工修改'], rolledBack: false };
    }
    delete order.overrides[layer];
    refreshAt(order);
    return { ok: true, layer };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/**
 * 把某一档「标记为已触发」：按该档挂单价立即成交（记 manualFill=true，可撤销）。
 * 只允许挂单价 <= 现价的情况 —— 高于现价说明还没触发，标记了就是造假。
 */
export function markAddFilled(order, layer) {
  const snap = cloneOrder(order);
  try {
    if (!order || order.status !== 'running') return editErr('策略单已停止，不能操作');
    const p = order.position;
    if (!p) return editErr('当前空仓，没有加仓单');
    const ord = (order.orders || []).find((x) => x.kind === 'add' && x.layer === layer);
    if (!ord) return editErr(`第 ${layer} 层加仓单不存在`);
    if (!Number.isFinite(order.lastPrice) || order.lastPrice <= 0) return editErr('还没有可用现价');
    if (ord.price > order.lastPrice + EPS) {
      return editErr(`挂单价 ${ord.price.toFixed(2)} 高于现价 ${order.lastPrice.toFixed(2)}，还没触发，不能标记为已触发`);
    }
    if (ord.amount * (1 + feeRate(order)) > order.cash + EPS) return editErr('可用资金不足，无法成交');
    const i = Number.isFinite(order.lastIndex) && order.lastIndex >= 0 ? order.lastIndex : 0;
    const bar = { t: Number.isFinite(order.lastTime) ? order.lastTime : Math.floor(Date.now() / 1000) };
    const price = ord.price;
    const amount = ord.amount;
    buy(order, i, bar, price, layer, amount, { manual: true });
    if (ord.extraId) {
      // 额外添加的档也要从本轮移除，否则刷新时又被挂回来（同一张单重复出现）。
      // 快照存进成交记录，「撤销」时按原 id / 原价位还原，保证槽位与价格都不漂。
      const removed = (order.extras || []).find((x) => x.id === ord.extraId) || null;
      order.extras = (order.extras || []).filter((x) => x.id !== ord.extraId);
      const fill = order.fills[order.fills.length - 1];
      if (fill && removed) fill.extra = JSON.parse(JSON.stringify(removed));
    } else if (order.overrides) {
      delete order.overrides[layer];
    }
    refreshOrders(order, i);
    return { ok: true, layer, price, amount };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 撤销「手工标记为已触发」的那一笔（自动成交不可回滚）；资金、持仓、止盈价一起还原 */
export function unfillManualAdd(order, layer) {
  const snap = cloneOrder(order);
  try {
    const p = order.position;
    if (!p) return editErr('当前空仓，没有可撤销的成交');
    let at = -1;
    for (let k = order.fills.length - 1; k >= 0; k -= 1) {
      const f = order.fills[k];
      if (f.type === 'buy' && f.layer === layer && f.manualFill && f.cycle === p.cycle) { at = k; break; }
    }
    if (at < 0) return editErr('这层不是手工触发的，自动成交不能撤销');
    const f = order.fills[at];
    let li = -1;
    for (let k = p.layers.length - 1; k >= 0; k -= 1) {
      if (p.layers[k].layer === layer && Math.abs(p.layers[k].price - f.price) < 1e-9) { li = k; break; }
    }
    if (li < 0) return editErr('持仓层与成交记录不一致，已回滚');
    if (p.layers.length <= 1) return editErr('这是最后一层持仓，撤销后会变成空仓，已回滚');

    order.cash += f.amount + f.fee;
    order.fees -= f.fee;
    p.qty -= f.qty;
    p.cost -= f.amount;
    p.fees -= f.fee;
    p.layers.splice(li, 1);
    if (!(p.qty > 0)) return editErr('撤销后数量异常，已回滚');
    p.avg = p.cost / p.qty;
    p.lastBuyPrice = p.layers[p.layers.length - 1].price;
    order.fills.splice(at, 1);
    // 手工触发的是「额外添加的档」时，把它的原始记录放回本轮列表
    if (f.extra && !(order.extras || []).some((x) => x.id === f.extra.id)) {
      order.extras = (order.extras || []).concat(JSON.parse(JSON.stringify(f.extra)));
    }
    refreshOrders(order, Number.isFinite(f.i) ? f.i : 0);
    return { ok: true, layer };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/**
 * 额外添加一张加仓单：接在当前最低一档的下面（必须更低），
 * 只在本轮有效 —— 止盈/新一轮开始时和手工改价一起清空。
 */
export function validateExtraAdd(order, price, amount) {
  const errors = [];
  if (!order || order.status !== 'running') { errors.push('策略单已停止，不能添加'); return errors; }
  const p = order.position;
  if (!p) { errors.push('当前空仓，先有首单才能补加仓单'); return errors; }
  const v = Number(price);
  const a = Number(amount);
  if (!Number.isFinite(v) || v <= 0) errors.push('加仓价必须是大于 0 的数字');
  if (!Number.isFinite(a) || a < 1) errors.push('挂单金额至少 1 USDT');
  if (Number.isFinite(v)) {
    const anchor = anchorPriceOf(p);
    if (Number.isFinite(anchor) && v >= anchor - EPS) {
      errors.push(`加仓价必须低于本轮首单价 ${anchor.toFixed(2)}`);
    }
    if (Number.isFinite(order.lastPrice) && v >= order.lastPrice - EPS) {
      errors.push(`加仓价必须低于现价 ${order.lastPrice.toFixed(2)}`);
    }
    const adds = (order.orders || []).filter((x) => x.kind === 'add')
      .slice().sort((x, y) => y.price - x.price);
    const lowest = adds[adds.length - 1];
    if (lowest && !(v < lowest.price - EPS)) {
      errors.push(`要低于当前最低一档「${lowest.label}」的 ${lowest.price.toFixed(2)}`);
    }
    if (adds.length >= MAX_VISIBLE_LEVELS) {
      errors.push(`挂单档位已达上限 ${MAX_VISIBLE_LEVELS} 档，先删掉一档或调小最大层数再添加`);
    }
  }
  if (Number.isFinite(a)) {
    const need = a * (1 + feeRate(order));
    if (need > order.cash + EPS) {
      errors.push(`可用资金不足（需要 ${need.toFixed(2)}，可用 ${order.cash.toFixed(2)}）`);
    }
  }
  return errors;
}

/** 真正添加；冲突导致挂不上时整体回滚 */
export function addExtraOrder(order, price, amount) {
  const snap = cloneOrder(order);
  try {
    const errors = validateExtraAdd(order, price, amount);
    if (errors.length) return { ok: false, errors, rolledBack: false };
    // 不存层号：层号由 refreshOrders 按「持仓层数 + 位置」统一生成，
    // 存档号会和自动阶梯的递增号段撞车（重复 / 跳号）。
    const ex = { id: newExtraId(), price: round8(Number(price)), amount: Number(amount) };
    order.extras = (order.extras || []).concat(ex);
    refreshAt(order);
    if (!order.orders.some((x) => x.extraId === ex.id)) {
      restoreOrder(order, snap);
      return editErr('这笔加仓单与现有档位冲突，未添加');
    }
    return { ok: true, extra: ex, layer: (order.orders.find((x) => x.extraId === ex.id) || {}).layer };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 删除额外添加的加仓单（不影响自动阶梯与手工改价） */
export function removeExtraOrder(order, extraId) {
  const snap = cloneOrder(order);
  try {
    if (!(order.extras || []).some((x) => x.id === extraId)) {
      return { ok: false, errors: ['这张加仓单不存在'], rolledBack: false };
    }
    order.extras = order.extras.filter((x) => x.id !== extraId);
    refreshAt(order);
    return { ok: true };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/**
 * 删除一档**未成交**的加仓挂单（撤单）。
 * 只把该层号放进 removedLayers，refreshOrders 之后永远跳过这个槽位：
 *   - 不动持仓 / 资金 / 成交记录（已成交的行不能删，手工成交请走「撤销」）；
 *   - 该号留空、不重排、不往深处补新档，其余档的层号与参数层绑定保持不变；
 *   - 只在本轮有效，止盈 / 新一轮开始随 overrides、extras 一起清空。
 */
export function deleteAddOrder(order, layer) {
  const snap = cloneOrder(order);
  try {
    if (!order || order.status !== 'running') return editErr('策略单已停止，不能操作');
    if (!order.position) return editErr('当前空仓，没有加仓挂单');
    const ord = (order.orders || []).find((x) => x.kind === 'add' && x.layer === layer);
    if (!ord) return editErr(`第 ${layer} 层加仓挂单不存在（已成交的不能删除）`);
    if (ord.extraId) {
      const removed = (order.extras || []).find((x) => x.id === ord.extraId) || null;
      order.extras = (order.extras || []).filter((x) => x.id !== ord.extraId);
      if (removed) {
        // 留快照：这类档没有「参数阶梯价」可推，恢复时必须按原 id / 原价挂回
        const snapExtra = Object.assign({ layer }, JSON.parse(JSON.stringify(removed)));
        order.removedExtras = (order.removedExtras || []).concat(snapExtra);
      }
    } else if (order.overrides) {
      delete order.overrides[layer];           // 这档的手工改价一起作废
    }
    order.removedLayers = Array.isArray(order.removedLayers) ? order.removedLayers : [];
    if (!order.removedLayers.includes(layer)) order.removedLayers.push(layer);
    refreshAt(order);
    if ((order.orders || []).some((x) => x.kind === 'add' && x.layer === layer)) {
      restoreOrder(order, snap);
      return editErr('这档挂单删除后仍被重挂，已回滚');
    }
    return { ok: true, layer, removed: true };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 恢复被删除的槽位（误删兜底；已成交的层号不能恢复） */
export function restoreAddOrder(order, layer) {
  const snap = cloneOrder(order);
  try {
    if (!order || order.status !== 'running') return editErr('策略单已停止，不能操作');
    const list = Array.isArray(order.removedLayers) ? order.removedLayers : [];
    if (!list.includes(layer)) return editErr(`第 ${layer} 层没有被删除`);
    const filled = (order.fills || []).some(
      (f) => f.type === 'buy' && f.cycle === (order.position && order.position.cycle) && f.layer === layer);
    if (filled) return editErr(`第 ${layer} 层已经成交，不能恢复挂单`);
    order.removedLayers = list.filter((x) => x !== layer);
    // 删的是「额外添加的档」时把快照放回 extras，刷新后会挂回原层号 / 原价位
    const exSnap = (order.removedExtras || []).find((x) => x.layer === layer);
    if (exSnap) {
      const back = Object.assign({}, exSnap);
      delete back.layer;
      if (!(order.extras || []).some((x) => x.id === back.id)) {
        order.extras = (order.extras || []).concat(back);
      }
      order.removedExtras = order.removedExtras.filter((x) => x.layer !== layer);
    }
    refreshAt(order);
    if (!(order.orders || []).some((x) => x.kind === 'add' && x.layer === layer)) {
      restoreOrder(order, snap);
      return editErr('这档挂单恢复失败（可能已被参数层数限制），已回滚');
    }
    return { ok: true, layer };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 改止盈价：不得低于含费保本价（风控硬线），否则拒绝 */
export function editTakeProfit(order, price) {
  const snap = cloneOrder(order);
  try {
    if (!order || order.status !== 'running') return editErr('策略单已停止，不能修改');
    const p = order.position;
    if (!p) return editErr('当前空仓，没有止盈单');
    const v = round8(Number(price));
    if (!Number.isFinite(v) || v <= 0) return editErr('止盈价必须是大于 0 的数字');
    const be = breakEvenPrice(p.cost, p.fees, p.qty, feeRate(order));
    if (Number.isFinite(be) && v < be - EPS) {
      return editErr(`止盈价不能低于含费保本价 ${be.toFixed(2)}，否则平仓会亏损`);
    }
    order.tpOverride = v;
    refreshAt(order);
    return { ok: true, price: v, breakEven: be };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 撤销手工止盈价，回到策略价（含费保本价 ×(1+止盈幅度)） */
export function resetTakeProfit(order) {
  const snap = cloneOrder(order);
  try {
    if (!Number.isFinite(order.tpOverride)) {
      return { ok: false, errors: ['止盈价没有手工修改'], rolledBack: false };
    }
    order.tpOverride = null;
    refreshAt(order);
    return { ok: true };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/**
 * 某一层加仓单「现在能不能卖」的只读报价：面板据此决定要不要显示「卖出」按钮。
 * 盈利口径＝现价高于这一档自己的含费保本价（买入金额＋买入费、再扣一次卖出费）。
 */
export function layerSellQuote(order, layer, opts = {}) {
  const bad = (reason) => ({ sellable: false, reason });
  if (!order || order.status !== 'running' || !order.position) return bad('策略单未运行或当前空仓');
  if (!(Number(layer) > 1)) return bad('首单不单独卖出，请走整轮止盈');
  const p = order.position;
  const fills = order.fills || [];
  // 取这一层**最近一次**买入：卖出后该档会重新挂出、回落时能再成交，
  // 所以「做 T」可以反复，不能因为历史上卖过一次就永久禁用。
  let buyIdx = -1;
  for (let i = fills.length - 1; i >= 0; i -= 1) {
    const x = fills[i];
    if (x.type === 'buy' && x.cycle === p.cycle && x.layer === layer) { buyIdx = i; break; }
  }
  if (buyIdx < 0) return bad('本轮没有这一层的买入记录');
  const f = fills[buyIdx];
  for (let i = buyIdx + 1; i < fills.length; i += 1) {
    const s = fills[i];
    if (s.type === 'sell' && s.partial && s.cycle === p.cycle && s.layer === layer) {
      return bad('这一层已经卖出，等它重新成交后再卖');
    }
  }
  if (!p.layers.some((x) => x.layer === layer)) return bad('这一层已不在持仓中');
  // 优先用调用方给的实时价。自动成交发生在下跌那根 K 线，order.lastPrice 会一直停在
  // 那个低点，反弹后界面实时价已涨却仍判「未盈利」→ 自动成交的档永远看不到卖出按钮。
  const live = Number.isFinite(opts.price) && opts.price > 0 ? opts.price : NaN;
  const fallback = Number.isFinite(order.lastPrice) && order.lastPrice > 0 ? order.lastPrice : NaN;
  const price = Number.isFinite(live) ? live : fallback;
  if (!Number.isFinite(price)) return bad('还没有可用现价');
  const be = breakEvenPrice(f.amount, f.fee, f.qty, feeRate(order));
  const gross = f.qty * price;
  const fee = gross * feeRate(order);
  const pnl = gross - fee - f.amount - f.fee;
  return {
    sellable: price > be + EPS && pnl > 0,
    price, breakEven: be, estPnl: pnl, qty: f.qty,
    reason: price > be + EPS && pnl > 0 ? '' : `这一档尚未盈利（含费保本价 ${be.toFixed(2)}）`,
  };
}

/**
 * 卖出某一层已盈利的加仓单（分批止盈）。
 * 只平掉这一档的数量，持仓 / 均价 / 保本价跟着减，其余层与全部挂单原样留着，
 * **本轮继续运行**（不清 position、不重开轮、不加 cycles/wins）。
 * 成交记一条 `type:'sell' + partial:true`，orderCycles 会把它单独列成一条历史记录。
 */
export function sellProfitableLayer(order, layer, opts = {}) {
  const snap = cloneOrder(order);
  try {
    // 报价与成交必须用同一个价格：传入实时价时，盈利判定也按它算，
    // 否则「按 A 价判定盈利、按 B 价成交」会出现卖在亏损位的口子。
    const q = layerSellQuote(order, layer, opts);
    if (!q.sellable) return editErr(q.reason || '这一层当前不能卖出');
    const p = order.position;
    const fills = order.fills || [];
    let buyIdx = -1;
    for (let i = fills.length - 1; i >= 0; i -= 1) {
      const x = fills[i];
      if (x.type === 'buy' && x.cycle === p.cycle && x.layer === layer) { buyIdx = i; break; }
    }
    if (buyIdx < 0) return editErr('持仓层与成交记录不一致，已回滚');
    const f = fills[buyIdx];
    let li = -1;
    for (let i = p.layers.length - 1; i >= 0; i -= 1) {
      if (p.layers[i].layer === layer) { li = i; break; }
    }
    if (li < 0) return editErr('持仓层与成交记录不一致，已回滚');
    const price = Number.isFinite(opts.price) && opts.price > 0 ? opts.price : q.price;
    const gross = f.qty * price;
    const fee = gross * feeRate(order);
    const pnl = gross - fee - f.amount - f.fee;
    if (!(pnl > 0)) return editErr('按这个价卖出不能盈利，已回滚');

    order.cash += gross - fee;
    order.fees += fee;
    p.qty -= f.qty;
    p.cost -= f.amount;
    p.fees -= f.fee;
    p.layers.splice(li, 1);
    if (!(p.qty > 0)) return editErr('卖出后持仓数量异常，已回滚');
    p.avg = p.cost / p.qty;
    p.lastBuyPrice = p.layers.length ? p.layers[p.layers.length - 1].price : p.lastBuyPrice;

    const i = Number.isFinite(order.lastIndex) && order.lastIndex >= 0 ? order.lastIndex : 0;
    const t = Number.isFinite(order.lastTime) ? order.lastTime : Math.floor(Date.now() / 1000);
    order.fills.push({
      i, t, type: 'sell', price, qty: f.qty, amount: gross, fee, layer,
      cycle: p.cycle, avg: p.avg, pnl,
      roi: f.amount > 0 ? (pnl / f.amount) * 100 : 0,
      label: `卖出加仓${layer}`, partial: true, manual: true,
    });
    trimFills(order);
    // 持仓变了，含费保本价也变，手工止盈价必须失效重算
    order.tpOverride = null;
    refreshOrders(order, i);
    return { ok: true, layer, price, qty: f.qty, pnl, breakEven: q.breakEven };
  } catch (e) {
    restoreOrder(order, snap);
    return editErr(`内部错误，已回滚：${e && e.message ? e.message : e}`);
  }
}

/** 按当前参数重排挂单（外部改了 extras/overrides 之后调用，也方便单测直接驱动） */
export function reflowOrders(order) {
  refreshAt(order);
  return order;
}

/** 选中单的统计（面板用）；浮盈亏按最后收盘价、扣一次卖出手续费估算 */
export function orderStats(o, lastPrice) {
  const px = Number.isFinite(lastPrice) && lastPrice > 0
    ? lastPrice : (Number.isFinite(o.lastPrice) ? o.lastPrice : NaN);
  const p = o.position;
  const holdingValue = p && Number.isFinite(px) ? p.qty * px : 0;
  // 未实现：只按「已经成交的层」算成本（买入金额 + 已付买入手续费），现价市值相减。
  // 还没卖出，不预扣卖出手续费。
  const positionCost = p ? p.cost + p.fees : 0;
  const floating = p && Number.isFinite(px) ? holdingValue - positionCost : 0;
  // 已实现：只从「止盈成交」记录求和 —— 没有平仓成交就不该凭空出现盈亏，
  // 也避免累加状态与成交记录在序列化恢复后不一致。
  const realizedPnl = o.fills.reduce(
    (sum, f) => sum + (f.type === 'sell' && Number.isFinite(f.pnl) ? f.pnl : 0), 0);
  return {
    price: px,
    equity: o.cash + holdingValue,
    cash: o.cash,
    budget: o.budget,
    realizedPnl,
    positionCost,
    floating,
    totalPnl: realizedPnl + floating,
    roi: o.budget > 0 ? ((realizedPnl + floating) / o.budget) * 100 : 0,
    cycles: o.cycles,
    wins: o.wins,
    winRate: o.cycles > 0 ? (o.wins / o.cycles) * 100 : 0,
    openLayers: p ? p.layers.length : 0,
    avg: p ? p.avg : null,
    buyCount: o.fills.filter((f) => f.type === 'buy').length,
    sellCount: o.fills.filter((f) => f.type === 'sell').length,
    fees: o.fees,
  };
}

/**
 * 从成交记录重建「轮次」：按 cycle 分组，取买入层数/成本/均价，
 * 有卖出成交的轮次带平仓价、盈亏与收益率；当前未平仓轮 closed=false。
 * 最近的轮次在前。
 */
export function orderCycles(o) {
  const map = new Map();
  for (const f of o.fills || []) {
    if (!map.has(f.cycle)) map.set(f.cycle, []);
    map.get(f.cycle).push(f);
  }
  const out = [];
  for (const [cycle, list] of map) {
    const buys = list.filter((f) => f.type === 'buy');
    const sells = list.filter((f) => f.type === 'sell');
    // 分批止盈（partial）不等于整轮平仓：本轮还在跑，closed 只能由整轮止盈决定。
    const closeSell = sells.find((f) => !f.partial);
    if (!buys.length) continue;
    const cost = buys.reduce((sum, f) => sum + f.amount, 0);
    const qty = buys.reduce((sum, f) => sum + f.qty, 0);
    out.push({
      cycle,
      layers: buys.length,
      cost,
      qty,
      avg: qty > 0 ? cost / qty : 0,
      startT: buys[0].t,
      endT: closeSell ? closeSell.t : null,
      exitPrice: closeSell ? closeSell.price : null,
      pnl: closeSell && Number.isFinite(closeSell.pnl) ? closeSell.pnl : null,
      roi: closeSell && cost > 0 ? (closeSell.pnl / cost) * 100 : null,
      closed: !!closeSell,
      partialSells: sells.filter((f) => f.partial).length,
    });
    // 每笔「卖出已盈利的加仓单」在历史成交里单独占一条（用户要的「加一轮」）
    for (const s of sells.filter((f) => f.partial)) {
      const bf = buys.find((f) => f.layer === s.layer);
      out.push({
        cycle, partial: true, layer: s.layer,
        label: `加仓${s.layer} 分批止盈`,
        layers: 1,
        cost: bf ? bf.amount : 0,
        qty: s.qty,
        avg: bf && bf.qty > 0 ? bf.amount / bf.qty : (s.qty > 0 ? s.amount / s.qty : 0),
        startT: s.t, endT: s.t, exitPrice: s.price,
        pnl: Number.isFinite(s.pnl) ? s.pnl : null,
        roi: Number.isFinite(s.roi) ? s.roi : null,
        closed: true,
      });
    }
  }
  // 同轮内：分批止盈记录排在当前持仓轮前面（刚发生的事放最上）
  return out.sort((a, b) => (b.cycle - a.cycle)
    || ((b.partial ? 1 : 0) - (a.partial ? 1 : 0))
    || ((Number(b.startT) || 0) - (Number(a.startT) || 0)));
}

/**
 * 现存策略单按创建顺序重排连续编号：已删除的单不占号、不参与排序。
 * 原地修改 no，返回下一个可用编号（= 现存单数 + 1）。
 */
export function renumberOrders(list) {
  const arr = Array.isArray(list) ? list : [];
  arr.slice()
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0)
      || (Number(a.no) || 0) - (Number(b.no) || 0))
    .forEach((o, idx) => {
      o.no = idx + 1;
      // 默认名尾部带 `#编号`（如「马丁格尔 #3」）。只改 no 会出现「#2 位却叫 #3」的
      // 自相矛盾，所以一并把尾部的旧编号换成新编号；用户自定义名（不以 #数字 结尾）不动。
      if (typeof o.name === 'string' && /#\d+\s*$/.test(o.name)) {
        o.name = o.name.replace(/#\d+\s*$/, `#${o.no}`);
      }
    });
  return arr.length + 1;
}

/** 交给图表画常驻水平线 + 右侧价格轴价签 */
export function orderLines(o) {
  return (o.orders || []).map((x) => ({
    price: x.price, kind: x.kind, label: x.label,
    layer: x.layer || 0, amount: x.amount || 0,
    orderNo: o.no, orderName: o.name, orderId: o.id, color: o.color,
    pending: !!x.pending, extraId: x.extraId || null,
  }));
}

/** 交给图表画买卖点三角；mode:'live' 让绘制层不要画回测那种「轮内水平虚线」 */
export function orderView(o) {
  return { id: 'live', mode: 'live', orderNo: o.no, marks: o.fills.slice(), cycles: [] };
}
