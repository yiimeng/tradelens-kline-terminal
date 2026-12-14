/* 策略引擎：纯函数，无 DOM 依赖，可直接在 Node 里跑单测。
 *
 * 设计约定（写新策略时也照这个来）：
 *   - 输入 bars（[{t,o,h,l,c,v}]）+ 归一化参数，输出 { marks, cycles, equity, stats }。
 *   - 触发只用「已经走完的这根 K 线」的收盘价（不含未来函数），但**成交价一律取挂单价**：
 *     加仓单 = 上一次买入价 ×(1−补仓跌幅)，止盈单 = 含费保本价 ×(1+止盈幅度)。
 *     这是限价挂单语义，与 strategyLive（实盘）完全同口径 —— 两套引擎对同一段行情
 *     必须给出相同的成交序列，由 test/unit-strategy-parity.mjs 守住。
 *   - 首单是市价单，按该根收盘价成交。
 *   - 一根 K 线可以连续穿过多档加仓单（按价位从高到低逐档成交，单根上限 MAX_VISIBLE_LEVELS）。
 *   - marks 是给图表画买卖点用的：{ i, t, type:'buy'|'sell', price, layer, cycle, ... }。
 *     索引 i 直接对应 chart.bars 的下标，图表按 timeScale.x(i) 定位。
 *   - 金额一律用计价货币（USDT / 元），数量 = 金额 / 成交价；手续费双边按成交额计。
 */

const clampNum = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export const STRATEGY_ORDER = ['martingale'];

/**
 * 运行时注册策略（目前只给 AI 生成的规格用）。
 * 注册后 `runStrategy` / `normalizeStrategyParams` / 右侧下拉框全都按同一套约定工作，
 * 不需要为 AI 策略另写一条链路。
 */
export function registerStrategy(def) {
  if (!def || !def.id || typeof def.run !== 'function') return false;
  if (!Array.isArray(def.params)) def.params = [];
  STRATEGIES[def.id] = def;
  if (!STRATEGY_ORDER.includes(def.id)) STRATEGY_ORDER.push(def.id);
  return true;
}

/** 注销（删掉一条 AI 策略时用）；内置策略不许删 */
export function unregisterStrategy(id) {
  if (!id || id === 'martingale' || !STRATEGIES[id]) return false;
  delete STRATEGIES[id];
  const i = STRATEGY_ORDER.indexOf(id);
  if (i >= 0) STRATEGY_ORDER.splice(i, 1);
  return true;
}

/** 层数上限可到 200，但图上一次最多预挂/绘制 24 档，避免把价格轴压成一条线 */
export const MAX_VISIBLE_LEVELS = 24;

/** 第 layer 层的买入金额：第 1 层用首单金额，第 2 层起以「加仓金额」为基数按倍数相乘 */
export function layerAmount(p, layer) {
  if (layer <= 1) return p.baseOrder;
  return p.addOrder * p.multiplier ** (layer - 2);
}

/** 按当前参数跑满所有层需要的最大占用资金（含买入手续费）；溢出返回 Infinity */
export function requiredCapital(p) {
  const maxLayers = Math.max(1, Math.round(p.maxLayers));
  let sum = p.baseOrder;
  for (let layer = 2; layer <= maxLayers; layer += 1) {
    const a = layerAmount(p, layer);
    if (!Number.isFinite(a) || a <= 0) return Infinity;
    sum += a;
    if (!Number.isFinite(sum)) return Infinity;
  }
  const total = sum * (1 + p.feePct / 100);
  return Number.isFinite(total) ? total : Infinity;
}

/**
 * 含费保本价：卖出净额（扣卖出手续费）刚好覆盖「买入金额 + 买入手续费」的价格。
 *   qty × P × (1−fee) = cost + buyFees  →  P = (cost + buyFees) / (qty × (1−fee))
 */
export function breakEvenPrice(cost, buyFees, qty, feeRate) {
  if (!(qty > 0) || !Number.isFinite(feeRate) || feeRate >= 1) return NaN;
  return (cost + buyFees) / (qty * (1 - feeRate));
}

/** 止盈目标：保本价上方 X%，保证扣掉双边手续费后这一轮确实盈利；fee=0 时退化为均价×(1+X%) */
export function takeProfitPrice(cost, buyFees, qty, feeRate, tpPct) {
  const be = breakEvenPrice(cost, buyFees, qty, feeRate);
  return Number.isFinite(be) ? be * (1 + tpPct / 100) : NaN;
}

/** 参数定义：label/输入框/hint 三行结构由右侧面板消费；min/max/step 同时用于归一化 */
const MARTINGALE_PARAMS = [
  { key: 'baseOrder', label: '首单金额', def: 1000, min: 1, max: 1e9, step: 10, unit: 'USDT', hint: '每轮第 1 层买入的金额' },
  { key: 'addOrder', label: '加仓金额', def: 2000, min: 1, max: 1e9, step: 10, unit: 'USDT', hint: '第 2 层的买入金额；之后每层按加仓倍数相乘' },
  { key: 'dropPct', label: '补仓跌幅', def: 3, min: 0.1, max: 50, step: 0.1, unit: '%', hint: '较上一次买入价下跌多少触发加仓' },
  { key: 'multiplier', label: '加仓倍数', def: 2, min: 1, max: 10, step: 0.1, unit: '×', hint: '加仓金额按此倍数逐层相乘（第 3 层 = 加仓金额 × 倍数）' },
  { key: 'takeProfitPct', label: '止盈幅度', def: 2, min: 0.1, max: 50, step: 0.1, unit: '%', hint: '含费保本价上方的盈利目标，达标全部平仓' },
  { key: 'maxLayers', label: '最大层数', def: 6, min: 1, max: 200, step: 1, unit: '层', hint: '含首单在内最多补到几层；图上最多预挂 24 档' },
  { key: 'feePct', label: '手续费', def: 0.05, min: 0, max: 5, step: 0.01, unit: '%', hint: '买入与卖出各按成交额收取一次' },
  { key: 'cooldown', label: '平仓间隔', def: 1, min: 0, max: 100, step: 1, unit: '根', hint: '平仓后隔几根 K 线再开下一轮' },
];

/**
 * 马丁格尔回测。
 *
 * 一轮（cycle）的状态机：
 *   1. 无持仓且过了冷却期 → 按收盘价买入第 1 层（市价单，金额 baseOrder）。
 *   2. 持仓中，先判止盈：收盘价 >= 含费保本价 × (1+止盈%) → 按**止盈挂单价**全部卖出，
 *      本轮结束（记录盈亏），冷却 cooldown 根后重新开轮。
 *   3. 未止盈：收盘价 <= 上一次买入价 × (1-补仓跌幅%) → 按该**挂单价**成交一层，
 *      金额 = layerAmount(p, 层号)，更新加权均价与阶梯锚点；同一根可连续成交多档。
 *   同一根 K 线「止盈优先」，不会既补仓又平仓，结果完全确定、可手算复现。
 *   数据结束时仍持仓 → openCycle 记浮动盈亏，不计入已实现盈亏。
 */
export function runMartingale(bars, rawParams, opts = {}) {
  const p = normalizeStrategyParams('martingale', rawParams);
  const list = Array.isArray(bars) ? bars : [];
  const out = {
    id: 'martingale',
    params: p,
    marks: [],
    cycles: [],
    equity: [],
    openCycle: null,
    stats: {
      bars: list.length,
      barsUsed: 0,
      startTime: null,
      cycles: 0, wins: 0, losses: 0, winRate: 0,
      realizedPnl: 0, invested: 0, fees: 0, roi: 0,
      maxDrawdown: 0, maxDrawdownPct: 0, maxLayers: 0,
      buyCount: 0, sellCount: 0,
      openLayers: 0, openCost: 0, openAvg: null, openPnl: 0,
    },
  };
  const st = out.stats;
  if (list.length < 2) return out;

  const fee = p.feePct / 100;
  const drop = p.dropPct / 100;
  const maxLayers = Math.max(1, Math.round(p.maxLayers));
  const cooldown = Math.max(0, Math.round(p.cooldown));
  // 百分比是二进制小数，100*0.97 这类触发价会落在 97.00000000000001；
  // 正好压线的一根 K 线必须算触发，否则「同样参数跑两次结果不同」。
  const EPS = 1e-9;

  // 回测起始时间（秒）：只处理 t >= startTime 的 K 线，marks 的索引仍是原始 bars 下标
  const fromT = Number(opts.startTime);
  let startIdx = 0;
  if (Number.isFinite(fromT) && fromT > 0) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t < fromT) lo = mid + 1; else hi = mid;
    }
    startIdx = lo;
  }
  st.barsUsed = list.length - startIdx;
  st.startTime = startIdx < list.length ? list[startIdx].t : null;
  for (let k = 0; k < startIdx; k += 1) out.equity.push(0);  // 未参与区间净值记 0

  let hold = null;
  let nextStart = startIdx;
  let cycleNo = 0;
  let realized = 0;
  let invested = 0;
  let feePaid = 0;
  let peak = 0;
  let maxDD = 0;

  const buy = (i, price, layer) => {
    const amount = layerAmount(p, layer);
    if (!Number.isFinite(amount) || amount <= 0) return false;
    const qty = amount / price;
    const feeAmt = amount * fee;
    hold.layers.push({ i, t: list[i].t, price, amount, qty, layer });
    hold.qty += qty;
    hold.cost += amount;                 // 不含手续费的买入额，用于加权均价
    hold.fees += feeAmt;
    hold.avg = hold.cost / hold.qty;     // 不含费均价：止盈目标可手算
    hold.lastBuyPrice = price;
    invested += amount;
    feePaid += feeAmt;
    st.buyCount += 1;
    st.maxLayers = Math.max(st.maxLayers, layer);
    out.marks.push({
      i, t: list[i].t, type: 'buy', price, layer, cycle: hold.cycle,
      amount, qty, avg: hold.avg, label: `买${layer}`,
    });
    return true;
  };

  for (let i = startIdx; i < list.length; i += 1) {
    const bar = list[i];
    const price = Number(bar && bar.c);
    const valid = Number.isFinite(price) && price > 0;

    if (valid) {
      if (!hold && i >= nextStart) {
        hold = {
          cycle: ++cycleNo, start: i, layers: [], qty: 0, cost: 0, fees: 0,
          avg: price, lastBuyPrice: price,
        };
        if (!buy(i, price, 1)) { hold = null; cycleNo -= 1; }  // 金额溢出时别留空壳持仓
      } else if (hold) {
        const target = takeProfitPrice(hold.cost, hold.fees, hold.qty, fee, p.takeProfitPct);
        if (Number.isFinite(target) && price >= target - EPS) {
          // 止盈埋单是限价卖出：成交价取挂单价（target），收盘价只用于判触发。
          // 与实盘 fillTakeProfit 同一口径，跳空高开也不给「更优价」，两边结果才对得上。
          const gross = hold.qty * target;
          const sellFee = gross * fee;
          const pnl = gross - sellFee - hold.cost - hold.fees;
          const cost = hold.cost;
          const avg = hold.avg;
          const qty = hold.qty;
          const layers = hold.layers.length;
          const cycle = hold.cycle;
          const start = hold.start;
          out.marks.push({
            i, t: bar.t, type: 'sell', price: target, layer: 0, cycle,
            amount: gross, qty, avg, pnl,
            roi: cost > 0 ? (pnl / cost) * 100 : 0,
            label: pnl >= 0 ? '止盈' : '离场',
          });
          out.cycles.push({
            cycle, start, end: i, layers, cost, avg, price: target, pnl,
            roi: cost > 0 ? (pnl / cost) * 100 : 0,
            duration: i - start + 1,
            result: pnl > 0 ? 'win' : (pnl < 0 ? 'loss' : 'flat'),
          });
          realized += pnl;
          feePaid += sellFee;
          st.cycles += 1;
          st.sellCount += 1;
          if (pnl > 0) st.wins += 1; else st.losses += 1;
          hold = null;
          nextStart = i + 1 + cooldown;
        } else {
          // 加仓单阶梯预挂在上次买入价下方 (1−跌幅)，成交价 = 挂单价（不是收盘价）。
          // 收盘价一次穿过多档就逐档成交，与实盘「跳空穿多档」的行为一致；
          // 单根上限 MAX_VISIBLE_LEVELS，和实盘预挂档位数同源，避免一边 24 层一边跑满。
          for (let guard = 0; guard < MAX_VISIBLE_LEVELS; guard += 1) {
            if (hold.layers.length >= maxLayers) break;
            const levelPrice = hold.lastBuyPrice * (1 - drop);
            if (!(price <= levelPrice + EPS)) break;
            if (!buy(i, levelPrice, hold.layers.length + 1)) break;
          }
        }
      }
    }

    // 收盘后的净值（已实现 + 浮动），用于最大回撤；脏 bar 沿用上一根的状态
    let eq = realized;
    if (hold && valid) eq += hold.qty * price * (1 - fee) - hold.cost - hold.fees;
    out.equity.push(eq);
    if (eq > peak) peak = eq;
    if (peak - eq > maxDD) maxDD = peak - eq;
  }

  // 数据结束仍持仓：只报浮盈亏，不伪造一笔卖出
  if (hold) {
    const lastIdx = list.length - 1;
    const lastPrice = Number(list[lastIdx] && list[lastIdx].c);
    const px = Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : hold.avg;
    const floatPnl = hold.qty * px * (1 - fee) - hold.cost - hold.fees;
    out.openCycle = {
      cycle: hold.cycle, start: hold.start, end: lastIdx,
      layers: hold.layers.length, cost: hold.cost, avg: hold.avg,
      price: px, pnl: floatPnl, unrealized: true,
    };
    st.openLayers = hold.layers.length;
    st.openCost = hold.cost;
    st.openAvg = hold.avg;
    st.openPnl = floatPnl;
  }

  st.realizedPnl = realized;
  st.invested = invested;
  st.fees = feePaid;
  st.roi = invested > 0 ? (realized / invested) * 100 : 0;
  st.winRate = st.cycles > 0 ? (st.wins / st.cycles) * 100 : 0;
  st.maxDrawdown = maxDD;
  st.maxDrawdownPct = invested > 0 ? (maxDD / invested) * 100 : 0;
  return out;
}

export const STRATEGIES = {
  martingale: {
    id: 'martingale',
    name: '马丁格尔',
    short: '下跌加倍补仓 · 均价止盈',
    desc: '首单按首单金额买入；价格每较上一次买入下跌设定幅度就挂出一层加仓单（第 2 层用加仓金额、'
      + '之后按加仓倍数相乘）；含费保本价上方达到止盈幅度时限价全部平仓，随后开启下一轮。'
      + '触发用已收盘 K 线的收盘价、成交价取挂单价（限价单口径），与实盘一致，不含未来函数。',
    params: MARTINGALE_PARAMS,
    run: runMartingale,
  },
};

/** 参数默认值（NaN / 越界一律回到 def 或边界） */
export function strategyDefaults(id) {
  return normalizeStrategyParams(id, null);
}

export function normalizeStrategyParams(id, raw) {
  const def = STRATEGIES[id] || STRATEGIES.martingale;
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const p of def.params) {
    let v = Number(src[p.key]);
    if (!Number.isFinite(v)) v = p.def;
    out[p.key] = clampNum(v, p.min, p.max);
  }
  return out;
}

/** 统一入口：以后加策略只要往 STRATEGIES / STRATEGY_ORDER 里注册 */
export function runStrategy(id, bars, params, opts = {}) {
  const def = STRATEGIES[id] || STRATEGIES.martingale;
  return def.run(bars, params, opts);
}
