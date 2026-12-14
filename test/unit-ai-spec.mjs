/* AI 策略规格（DSL）单测：校验、编译、规则引擎口径、关键点位、JSON 解析。
 * 纯 Node，不依赖 Electron，也不联网。
 * 跑法：node test/unit-ai-spec.mjs
 */
import {
  validateSpec, specToStrategy, runRuleStrategy, describeSpec, levelList,
  parseModelJson, hashSpec, OPERATORS,
} from '../src/js/aiSpec.js';
import {
  STRATEGIES, STRATEGY_ORDER, registerStrategy, unregisterStrategy,
  runStrategy, strategyDefaults, normalizeStrategyParams,
} from '../src/js/strategies.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

const bar = (c, i, over = {}) => ({ t: 1700000000 + i * 3600, o: c, h: c, l: c, c, v: 1, ...over });
const barsOf = (closes) => closes.map((c, i) => bar(c, i));

const baseSpec = (over = {}) => Object.assign({
  engine: 'rules',
  side: 'long',
  name: '测试策略',
  type: 'trend',
  params: [
    { key: 'fast', label: '快线', value: 20, min: 2, max: 200, step: 1, reason: '快' },
    { key: 'slow', label: '慢线', value: 60, min: 3, max: 400, step: 1, reason: '慢' },
  ],
  entry: { all: [{ left: { ind: 'ema', lenParam: 'fast' }, op: 'crossUp', right: { ind: 'ema', lenParam: 'slow' } }] },
  exit: { stopLossPct: 5, takeProfitPct: 50 },
  sizing: { amount: 1000 },
}, over);

/** 校验 → 编译 → 用定义里的默认参数跑一遍 */
function runOn(bars, over = {}, pOver = {}) {
  const v = validateSpec(baseSpec(over));
  if (!v.ok) throw new Error(`spec invalid: ${v.errors.join(' / ')}`);
  const def = specToStrategy(v.spec);
  const params = {};
  for (const p of def.params) params[p.key] = p.def;
  Object.assign(params, pOver);
  return { res: runRuleStrategy(bars, params, def.spec), def, spec: v.spec, params };
}

/* ------------------------------------------------------------ 校验 */
{
  ok('拒绝非对象', !validateSpec(null).ok && !validateSpec('x').ok && !validateSpec([]).ok);
  ok('未知指标被拒', !validateSpec(baseSpec({
    entry: { all: [{ left: { ind: 'magic' }, op: '>', right: { ind: 'close' } }] },
  })).ok);
  ok('未知算子被拒', !validateSpec(baseSpec({
    entry: { all: [{ left: { ind: 'close' }, op: '==', right: { ind: 'close' } }] },
  })).ok);
  ok('缺入场条件被拒', !validateSpec(baseSpec({ entry: null })).ok);
  ok('缺风控被拒（无止损/止盈/出场条件）',
    !validateSpec(baseSpec({ exit: {} })).ok);
  ok('周期越界被拒', !validateSpec(baseSpec({
    params: [{ key: 'fast', label: '快线', value: 999, min: 2, max: 200, step: 1 }],
    entry: { all: [{ left: { ind: 'ema', lenParam: 'fast' }, op: '>', right: { ind: 'close' } }] },
  })).ok);
  ok('引用未定义参数被拒', !validateSpec(baseSpec({
    entry: { all: [{ left: { ind: 'ema', lenParam: 'nope' }, op: '>', right: { ind: 'close' } }] },
  })).ok);
  ok('做空降级为做多并给出 warning', (() => {
    const v = validateSpec(baseSpec({ side: 'short' }));
    return v.ok && v.spec.side === 'long' && v.warnings.some((w) => w.includes('做多'));
  })());
  ok('合法规格通过并补齐风控/资金参数', (() => {
    const v = validateSpec(baseSpec());
    const keys = v.spec.params.map((p) => p.key);
    return v.ok && ['fast', 'slow', 'orderAmount', 'stopLossPct', 'takeProfitPct', 'trailPct', 'feePct', 'cooldown']
      .every((k) => keys.includes(k));
  })());
  ok('每个参数都带理由（面板要展示）',
    validateSpec(baseSpec()).spec.params.every((p) => typeof p.reason === 'string' && p.reason.length > 0));
}

/* ------------------------------------------------------------ 阶梯引擎校验 */
{
  const ladderOk = {
    engine: 'ladder', name: '马丁', type: 'grid', side: 'long',
    params: [
      { key: 'baseOrder', label: '首单', value: 1000, min: 1, max: 1e9, step: 10 },
      { key: 'addOrder', label: '加仓', value: 2000, min: 1, max: 1e9, step: 10 },
      { key: 'dropPct', label: '跌幅', value: 3, min: 0.1, max: 50, step: 0.1 },
      { key: 'multiplier', label: '倍数', value: 2, min: 1, max: 10, step: 0.1 },
      { key: 'takeProfitPct', label: '止盈', value: 2, min: 0.1, max: 50, step: 0.1 },
      { key: 'maxLayers', label: '层数', value: 6, min: 1, max: 200, step: 1 },
      { key: 'feePct', label: '费率', value: 0.05, min: 0, max: 5, step: 0.01 },
      { key: 'cooldown', label: '间隔', value: 1, min: 0, max: 100, step: 1 },
    ],
  };
  ok('阶梯引擎：8 个参数齐全时通过', validateSpec(ladderOk).ok);
  ok('阶梯引擎：缺参数被拒', !validateSpec(Object.assign({}, ladderOk, {
    params: ladderOk.params.slice(0, 5),
  })).ok);
  ok('阶梯引擎不再要求 entry/exit', validateSpec(ladderOk).spec.entry == null);
}

/* ------------------------------------------------------------ 注册表 */
{
  const v = validateSpec(baseSpec());
  const def = specToStrategy(v.spec);
  ok('id 以 ai: 开头且稳定', def.id.startsWith('ai:') && def.id === specToStrategy(v.spec).id);
  ok('hashSpec 对参数变化敏感',
    hashSpec(v.spec) !== hashSpec(Object.assign({}, v.spec, { name: '别的名字' })));
  ok('注册后 runStrategy 能跑', (() => {
    registerStrategy(def);
    const params = normalizeStrategyParams(def.id, null);
    const r = runStrategy(def.id, barsOf(Array.from({ length: 40 }, (_, i) => 100 + i)), params);
    const good = STRATEGY_ORDER.includes(def.id) && r.stats.bars === 40;
    unregisterStrategy(def.id);
    return good && !STRATEGY_ORDER.includes(def.id);
  })());
  ok('内置策略不可注销', !unregisterStrategy('martingale') && !!STRATEGIES.martingale);
  ok('注册非法定义被拒', !registerStrategy({ id: 'x' }));
}

/* ------------------------------------------------------------ 规则引擎 */
{
  // 40 根横盘 100 → 40 根单边上涨：EMA20 必然上穿 EMA60
  // 横盘段必须长于慢线周期，否则 EMA60 还没定义价格就已经金叉了（测不到 crossUp）
  const closes = [...Array(80).fill(100), ...Array.from({ length: 60 }, (_, i) => 100 + (i + 1) * 2)];
  const bars = barsOf(closes);
  const { res } = runOn(bars, { exit: { stopLossPct: 30, takeProfitPct: 200 } }, { stopLossPct: 30, takeProfitPct: 200, feePct: 0 });
  const buys = res.marks.filter((m) => m.type === 'buy');
  ok('金叉产生入场', buys.length === 1, `buys=${buys.length}`);
  ok('入场价＝信号那根的收盘价（不含未来函数）',
    buys.length === 1 && buys[0].price === bars[buys[0].i].c,
    buys.length ? `${buys[0].price} vs ${bars[buys[0].i].c}` : '');
  ok('金叉前不入场（索引落在上涨段之后）', buys.length === 0 || buys[0].i >= 80);
  ok('stats 形状与马丁格尔一致',
    ['cycles', 'wins', 'losses', 'winRate', 'realizedPnl', 'invested', 'fees', 'roi',
      'maxDrawdown', 'maxDrawdownPct', 'buyCount', 'sellCount'].every((k) => k in res.stats));
  ok('equity 与 K 线等长', res.equity.length === bars.length);
}

{
  // 逐根精确控制：用 close 上穿固定阈值（const）制造确定的入场点
  const mk = (closes) => closes.map((c, i) => bar(c, i));
  const spec = {
    engine: 'rules', name: '阈值', type: 'other', side: 'long',
    params: [{ key: 'line', label: '阈值', value: 100, min: 1, max: 10000, step: 1 }],
    entry: { all: [{ left: { ind: 'close' }, op: 'crossUp', right: { ind: 'const', value: 100 } }] },
    exit: { stopLossPct: 10, takeProfitPct: 10 },
    sizing: { amount: 1000 },
  };
  const v = validateSpec(spec);
  ok('const 阈值规格通过校验', v.ok, v.errors.join('/'));
  const def = specToStrategy(v.spec);
  const params = { line: 100, orderAmount: 1000, stopLossPct: 10, takeProfitPct: 10, trailPct: 0, feePct: 0, cooldown: 0 };

  // 99 → 99.5 → 101：在 i=2 收盘 101 上穿阈值 100，入场价 101。
  // 之后一根 {o:95, l:88}：止损价 90.9 落在区间内，按挂单价成交。
  const b1 = [...mk([99, 99.5, 101]), bar(89, 3, { o: 95, h: 95, l: 88, c: 89 }), bar(88, 4)];
  const r1 = runRuleStrategy(b1, params, def.spec);
  const buy = r1.marks.find((m) => m.type === 'buy');
  const sell = r1.marks.find((m) => m.type === 'sell');
  ok('阈值上穿入场', !!buy && buy.i === 2 && buy.price === 101, JSON.stringify(buy));
  ok('止损价＝入场价×(1−10%)', !!sell && sell.label === '止损' && near(sell.price, 101 * 0.9), JSON.stringify(sell));

  // 跳空：开盘直接低于止损价 → 按开盘价成交，不给「挂单价」这个更优价
  const b1g = [...mk([99, 99.5, 101]), bar(85, 3, { o: 85, h: 86, l: 84, c: 85 })];
  const r1g = runRuleStrategy(b1g, params, def.spec);
  const s1g = r1g.marks.find((m) => m.type === 'sell');
  ok('跳空跌破止损按开盘价成交', !!s1g && near(s1g.price, 85), JSON.stringify(s1g));

  // 一根 K 同时击穿止损与止盈 → 止损优先（保守）
  const b2 = [...mk([99, 99.5, 101]), bar(120, 3, { o: 101, h: 130, l: 80, c: 120 })];
  const r2 = runRuleStrategy(b2, params, def.spec);
  const s2 = r2.marks.find((m) => m.type === 'sell');
  ok('同根触发止损与止盈时止损优先', !!s2 && s2.label === '止损' && near(s2.price, 101 * 0.9), JSON.stringify(s2));

  // 止盈：跳空高开不给更优价
  const b3 = [...mk([99, 99.5, 101]), bar(118, 3, { o: 101, h: 120, l: 100.5, c: 118 })];
  const r3 = runRuleStrategy(b3, params, def.spec);
  const s3 = r3.marks.find((m) => m.type === 'sell');
  ok('止盈成交价＝止盈挂单价（跳空按开盘价，不给更优价）',
    !!s3 && s3.label === '止盈' && near(s3.price, 101 * 1.1), JSON.stringify(s3));

  // 移动止损：峰值 120 回撤 5% → 止损抬到 114
  const p4 = Object.assign({}, params, { stopLossPct: 20, takeProfitPct: 200, trailPct: 5 });
  const b4 = [
    ...mk([99, 99.5, 101]),
    bar(119, 3, { o: 101, h: 120, l: 100, c: 119 }),
    bar(111, 4, { o: 119, h: 119, l: 110, c: 111 }),
    bar(110, 5),
  ];
  const r4 = runRuleStrategy(b4, p4, def.spec);
  const s4 = r4.marks.find((m) => m.type === 'sell');
  ok('移动止损按峰值回撤抬升止损', !!s4 && s4.label === '止损' && near(s4.price, 120 * 0.95, 1e-6),
    JSON.stringify(s4));

  // 冷却：平仓后隔 2 根才允许再入场
  const p5 = Object.assign({}, params, { cooldown: 2 });
  const b5 = mk([99, 99.9, 100.5, 101, 90, 101, 102, 103]);
  const r5 = runRuleStrategy(b5, p5, def.spec);
  const bs = r5.marks.filter((m) => m.type === 'buy');
  const ss = r5.marks.filter((m) => m.type === 'sell');
  ok('冷却期内不重开仓', bs.length >= 1 && ss.length >= 1
    && (bs.length < 2 || bs[1].i >= ss[0].i + 1 + 2),
  `buys=${bs.map((m) => m.i)} sells=${ss.map((m) => m.i)}`);
}

{
  // 无历史数据 / 单根数据不应崩
  ok('空数据返回空结果', runOn([], {}, {}).res.stats.bars === 0);
  ok('单根数据返回空结果', runOn(barsOf([100]), {}, {}).res.stats.bars === 1);
}

/* ------------------------------------------------------------ 规则文本 */
{
  const text = describeSpec(validateSpec(baseSpec()).spec);
  ok('规则文本包含指标与算子', text.includes('EMA(快线)') && text.includes('上穿') && text.includes('止损'));
  const ladder = validateSpec({
    engine: 'ladder', name: '马丁', type: 'grid', side: 'long',
    params: [
      { key: 'baseOrder', label: '首单', value: 1000, min: 1, max: 1e9, step: 10 },
      { key: 'addOrder', label: '加仓', value: 2000, min: 1, max: 1e9, step: 10 },
      { key: 'dropPct', label: '跌幅', value: 3, min: 0.1, max: 50, step: 0.1 },
      { key: 'multiplier', label: '倍数', value: 2, min: 1, max: 10, step: 0.1 },
      { key: 'takeProfitPct', label: '止盈', value: 2, min: 0.1, max: 50, step: 0.1 },
      { key: 'maxLayers', label: '层数', value: 6, min: 1, max: 200, step: 1 },
      { key: 'feePct', label: '费率', value: 0.05, min: 0, max: 5, step: 0.01 },
      { key: 'cooldown', label: '间隔', value: 1, min: 0, max: 100, step: 1 },
    ],
  });
  ok('阶梯规则文本走补仓口径', /跌 3% 加仓/.test(describeSpec(ladder.spec)));
}

/* ------------------------------------------------------------ 关键点位 */
{
  // 横盘段必须长于慢线周期，否则 EMA60 还没定义价格就已经金叉了（测不到 crossUp）
  const closes = [...Array(80).fill(100), ...Array.from({ length: 60 }, (_, i) => 100 + (i + 1) * 2)];
  const bars = barsOf(closes);
  const { res, spec, params } = runOn(bars, {}, { feePct: 0 });
  const levels = levelList(spec, params, bars, res);
  const kinds = levels.map((l) => l.kind);
  ok('点位含入场/止损/止盈', kinds.includes('entry') && kinds.includes('stop') && kinds.includes('target'));
  const entry = levels.find((l) => l.kind === 'entry');
  const stop = levels.find((l) => l.kind === 'stop');
  const target = levels.find((l) => l.kind === 'target');
  const closePx = bars.at(-1).c;
  const rawEntry = res.openCycle && Number.isFinite(res.openCycle.avg) ? res.openCycle.avg : closePx;
  const expectEntry = Math.abs(rawEntry - closePx) / closePx > 0.25 ? closePx : rawEntry;
  ok('入场价取当前持仓均价（空仓则取现价）', !!entry && near(entry.price, expectEntry),
    `${entry && entry.price} vs ${expectEntry}`);
  // 已平仓的历史成交不能当参照：空仓时无论最后一笔买在哪，都用现价
  const closed = levelList(spec, params, bars, {
    marks: [{ type: 'buy', price: bars.at(-1).c * 1.15 }], openCycle: null,
  });
  ok('空仓时不拿已平仓的买入价当入场线', near(closed.find((l) => l.kind === 'entry').price, closePx));
  // 极端浮亏也不当参照
  const deep = levelList(spec, params, bars, { marks: [], openCycle: { avg: bars.at(-1).c * 1.6 } });
  ok('浮亏超过 25% 时退回现价', near(deep.find((l) => l.kind === 'entry').price, closePx));
  ok('止损在入场下方、止盈在上方',
    stop.price < entry.price && target.price > entry.price,
    `${stop.price} / ${entry.price} / ${target.price}`);
  ok('支撑低于现价、阻力高于现价', levels.filter((l) => l.kind === 'support').every((l) => l.price < bars.at(-1).c)
    && levels.filter((l) => l.kind === 'resistance').every((l) => l.price > bars.at(-1).c));
  ok('点位全部为有限正数', levels.every((l) => Number.isFinite(l.price) && l.price > 0 && l.label));
  ok('空数据不产生点位', levelList(spec, params, [], null).length === 0);
}

/* ------------------------------------------- 程序内指标的「可调用性」 */
{
  // shift：读 N 根前的值（TWO 的「20 根前收盘」靠它）
  const specShift = {
    engine: 'rules', name: '加速', type: 'momentum', side: 'long',
    params: [{ key: 'n', label: '回看', value: 3, min: 1, max: 100, step: 1 }],
    entry: { all: [{ left: { ind: 'close' }, op: '>', right: { ind: 'close', shift: 3 } }] },
    exit: { stopLossPct: 50, takeProfitPct: 100 },
    sizing: { amount: 1000 },
  };
  const vs = validateSpec(specShift);
  ok('shift 通过校验', vs.ok, vs.errors.join('/'));
  const ds = specToStrategy(vs.spec);
  const ps = { n: 3, stopLossPct: 50, takeProfitPct: 100, feePct: 0, orderAmount: 1000 };
  const bs = barsOf([5, 4, 3, 2, 1, 2, 3]);
  const rs = runRuleStrategy(bs, ps, ds.spec);
  const b = rs.marks.find((m) => m.type === 'buy');
  ok('shift 取到 i-3 的值（i=6 时 3 > 2 才入场）', !!b && b.i === 6 && b.price === 3, JSON.stringify(b));
  ok('shift 越界被拒', !validateSpec(Object.assign({}, specShift, {
    entry: { all: [{ left: { ind: 'close' }, op: '>', right: { ind: 'close', shift: 999 } }] },
  })).ok);
  ok('规则文本标出回看根数', /3 根前/.test(describeSpec(vs.spec)));
}

{
  // TWO 的三色条件在引擎里可复现：强多 = c > EMA20 且 c > SMA20 且 c > 20 根前收盘
  const TWO_AQUA = { all: [
    { left: { ind: 'close' }, op: '>', right: { ind: 'ema', len: 20 } },
    { left: { ind: 'close' }, op: '>', right: { ind: 'sma', len: 20 } },
    { left: { ind: 'close' }, op: '>', right: { ind: 'close', shift: 20 } },
  ] };
  const TWO_DARK = { all: [
    { left: { ind: 'close' }, op: '<', right: { ind: 'ema', len: 20 } },
    { left: { ind: 'close' }, op: '<', right: { ind: 'sma', len: 20 } },
    { left: { ind: 'close' }, op: '<', right: { ind: 'close', shift: 20 } },
  ] };
  const specT = {
    engine: 'rules', name: 'TWO三色', type: 'trend', side: 'long',
    params: [],
    entry: TWO_AQUA, exit: { signal: TWO_DARK, stopLossPct: 0, takeProfitPct: 0 },
    sizing: { amount: 1000 },
  };
  const vt = validateSpec(specT);
  ok('TWO 三色规格通过校验', vt.ok, vt.errors.join('/'));
  const dt = specToStrategy(vt.spec);
  const pt = { stopLossPct: 0, takeProfitPct: 0, feePct: 0, orderAmount: 1000 };
  // 40 根上涨 → 60 根下跌：上涨段应出强多入场，下跌段应出强空离场
  const closes = [...Array.from({ length: 40 }, (_, i) => 100 + i * 2),
    ...Array.from({ length: 60 }, (_, i) => 178 - i * 2)];
  const bt = barsOf(closes);
  const rt = runRuleStrategy(bt, pt, dt.spec);
  const buys = rt.marks.filter((m) => m.type === 'buy');
  const sells = rt.marks.filter((m) => m.type === 'sell');
  ok('TWO 强多条件触发入场', buys.length > 0 && buys[0].i >= 20, `n=${buys.length} i=${buys[0] && buys[0].i}`);
  ok('TWO 强空条件触发离场', sells.length > 0 && sells.some((m) => m.i > 40), `n=${sells.length}`);
  ok('强多入场都在上涨段、强空离场都在下跌段',
    buys.every((m) => m.i < 42) && sells.every((m) => m.i >= 40));
}

{
  // KDJ / CCI / WPR / OBV / VWAP / RMA 都能算，且量纲正确
  const mk = (i) => ({ t: 1700000000 + i * 60, o: 100 + Math.sin(i / 3) * 5, h: 104 + Math.sin(i / 3) * 5, l: 96 + Math.sin(i / 3) * 5, c: 100 + Math.sin(i / 3) * 5, v: 10 + (i % 5) });
  const bars = Array.from({ length: 120 }, (_, i) => mk(i));
  const probe = (ind, args = {}) => {
    const spec = {
      engine: 'rules', name: 'p', type: 'other', side: 'long', params: [],
      entry: { all: [{ left: Object.assign({ ind }, args), op: '>', right: { ind: 'const', value: -1e9 } }] },
      exit: { stopLossPct: 50, takeProfitPct: 100 }, sizing: { amount: 1000 },
    };
    const v = validateSpec(spec);
    if (!v.ok) return { err: v.errors.join('/') };
    const dd = specToStrategy(v.spec);
    const r = runRuleStrategy(bars, { stopLossPct: 50, takeProfitPct: 100, feePct: 0, orderAmount: 1000 }, dd.spec);
    return { ok: true, r };
  };
  const ARGS = {
    kdj_k: { len: 9, smoothK: 3, smoothD: 3 },
    kdj_j: { len: 9, smoothK: 3, smoothD: 3 },
    cci: { len: 20 },
    wpr: { len: 14 },
    rma: { len: 20 },
  };
  for (const ind of ['kdj_k', 'kdj_j', 'cci', 'wpr', 'obv', 'vwap', 'rma', 'hlc3']) {
    const out = probe(ind, ARGS[ind] || {});
    ok(`引擎可计算 ${ind}`, out.ok === true && out.r.stats.bars === 120, out.err || '');
  }
  const kdjSpec = validateSpec({
    engine: 'rules', name: 'k', type: 'other', side: 'long', params: [],
    entry: { all: [{ left: { ind: 'kdj_k', len: 9 }, op: '>', right: { ind: 'const', value: -1e9 } }] },
    exit: { stopLossPct: 50, takeProfitPct: 100 }, sizing: { amount: 1000 },
  });
  ok('KDJ 参数可被 describe 渲染', /KDJ-K/.test(describeSpec(kdjSpec.spec)));
  ok('W%R 文本形如 W%R(14)', /W%R\(/.test(describeSpec(validateSpec({
    engine: 'rules', name: 'w', type: 'other', side: 'long', params: [],
    entry: { all: [{ left: { ind: 'wpr', len: 14 }, op: '>', right: { ind: 'const', value: -200 } }] },
    exit: { stopLossPct: 50, takeProfitPct: 100 }, sizing: { amount: 1000 },
  }).spec)));
}

{
  // 未知指标的错误消息必须把可用清单带上，模型才能一次改对
  const bad = validateSpec(baseSpec({
    entry: { all: [{ left: { ind: 'vrvp' }, op: '>', right: { ind: 'close' } }] },
  }));
  ok('未知指标报错带上可用清单', !bad.ok && bad.errors.some((e) => e.includes('可用') && e.includes('kdj_k')));
}

/* ------------------------------------------------------------ JSON 解析 */
{
  const good = parseModelJson('{"a":1}');
  ok('直接 JSON', good.ok && good.value.a === 1);
  const fenced = parseModelJson('这是结果：\n```json\n{"a":2}\n```\n以上。');
  ok('剥掉围栏与解释文字', fenced.ok && fenced.value.a === 2);
  const trailing = parseModelJson('{"a":3,}');
  ok('容忍尾逗号', trailing.ok && trailing.value.a === 3);
  const cn = parseModelJson('{“a”:4}');
  ok('容忍中文引号', cn.ok && cn.value.a === 4);
  const bad = parseModelJson('没有 JSON');
  ok('无 JSON 时明确失败', !bad.ok && !!bad.error);
  ok('算子白名单完整', OPERATORS.length === 6);
}

/* ------------------------------------------------------------ 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
