/* SMC / ICT 指标算法单测。
 *
 * 口径来自 joshyattridge/smart-money-concepts v0.0.27 的 smc.py，逐条钉住：
 * FVG 判定与缓解、连续合并、swing 窗口与首尾补点、BOS/CHOCH 四种形态、
 * OB 边界与缓解、流动性池聚合、前高前低分桶、时段跨午夜、回撤前 3 段清零、
 * swing 缓存、以及 8 个指标在注册表里的完整性。
 *
 * 跑法：node test/unit-smc.mjs
 */
import {
  swingHighsLows, cachedSwings, fvg, bosChoch, orderBlocks, liquidity,
  previousHighLow, sessions, retracements, SMC_SESSIONS, SMC_TIMEFRAMES,
} from '../src/js/smc.js';
import { INDICATORS, INDICATOR_ORDER, compileIndicator } from '../src/js/indicators.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-6) => Number.isFinite(a) && Math.abs(a - b) <= eps;
const bar = (o, h, l, c, v = 1, t = 0) => ({ t, o, h, l, c, v });
/** 用 h/l 序列造合法 K 线（o/c 取中值，避免出现 h<o 之类的脏数据） */
const hlBars = (rows, t0 = 1700000000, step = 3600) => rows.map(([h, l], i) => {
  const c = (h + l) / 2;
  return bar(c, h, l, c, i + 1, t0 + i * step);
});
const shlOf = (n, points) => {
  const hl = new Array(n).fill(null);
  const level = new Array(n).fill(null);
  for (const [i, dir, lv] of points) { hl[i] = dir; level[i] = lv; }
  return { hl, level };
};

/* ------------------------------------------------------------- 1. FVG */
{
  // i=3 看涨缺口：high[2]=11 < low[4]=14 且 c[3]>o[3]；top=low[4]=14, bottom=high[2]=11
  // i=6 看跌缺口：low[5]=19 > high[7]=18 且 c[6]<o[6]；top=low[5]=19, bottom=high[7]=18
  const rows = [
    [11, 9], [11, 9], [11, 9], [14, 11], [16, 14],
    [21, 19], [21, 19], [18, 16], [18, 16], [18, 16],
  ];
  const bars = hlBars(rows);
  bars[3] = bar(12, 14, 11, 13, 4, bars[3].t);
  bars[6] = bar(20, 21, 19, 19, 7, bars[6].t);
  const out = fvg(bars, false);
  ok('FVG/恰好两个缺口', out.length === 2, out.map((e) => `${e.i}:${e.dir}`).join(' '));
  ok('FVG/看涨口径 top=low[i+1] bottom=high[i-1]',
    out[0] && out[0].i === 3 && out[0].dir === 1 && out[0].top === 14 && out[0].bottom === 11,
    JSON.stringify(out[0]));
  ok('FVG/看跌口径 top=low[i-1] bottom=high[i+1]',
    out[1] && out[1].i === 6 && out[1].dir === -1 && out[1].top === 19 && out[1].bottom === 18,
    JSON.stringify(out[1]));
  ok('FVG/看跌被 high>=bottom 缓解于 i+2 之后',
    out[1] && out[1].mitigatedIndex === 8, String(out[1] && out[1].mitigatedIndex));
  ok('FVG/未缓解记 null', out[0] && out[0].mitigatedIndex === null,
    String(out[0] && out[0].mitigatedIndex));

  // 让最后一根低点回补看涨缺口（low[9]=10 <= top=14）
  const bars2 = bars.map((b) => ({ ...b }));
  bars2[9] = bar(17, 18, 10, 17, 10, bars2[9].t);
  ok('FVG/缓解从 i+2 起取第一个', fvg(bars2, false)[0].mitigatedIndex === 9,
    String(fvg(bars2, false)[0].mitigatedIndex));
}
{
  // 连续两个同向缺口：合并后取最高 top、最低 bottom，事件落在最后一根
  const rows = [
    [11, 9], [11, 9], [13, 11], [16, 14], [19, 15], [19, 15],
  ];
  const bars = hlBars(rows);
  bars[2] = bar(12, 13, 11, 12.5, 3, bars[2].t);
  bars[3] = bar(15, 16, 14, 15.5, 4, bars[3].t);
  const plain = fvg(bars, false);
  const joined = fvg(bars, true);
  ok('FVG/合并前 2 个连续缺口', plain.length === 2,
    plain.map((e) => `${e.i}:${e.dir}`).join(' '));
  ok('FVG/合并后只剩 1 个且边界取极值',
    joined.length === 1 && joined[0].i === 3 && joined[0].top === 15 && joined[0].bottom === 11,
    JSON.stringify(joined));
}

/* ------------------------------------------------------------- 2. Swing */
{
  // L=2 → 窗口 [i-1, i+2]，有效下标 [3, n-L-1=7]
  const rows = [
    [10, 8], [12, 10], [20, 18], [11, 9], [13, 11],
    [12, 10], [20, 18], [11, 9], [12, 10], [10, 8],
  ];
  const s = swingHighsLows(hlBars(rows), 2);
  const pts = [];
  for (let i = 0; i < s.hl.length; i += 1) if (s.hl[i] !== null) pts.push([i, s.hl[i], s.level[i]]);
  ok('Swing/前 2L-1 根无值', s.hl[0] === null || s.hl[0] === 1, `hl[0]=${s.hl[0]}（首尾补点后应为 1）`);
  ok('Swing/窗口内识别出 1 低 1 高',
    s.hl[3] === -1 && s.level[3] === 9 && s.hl[6] === 1 && s.level[6] === 20,
    `3:${s.hl[3]}/${s.level[3]} 6:${s.hl[6]}/${s.level[6]}`);
  ok('Swing/非极点保持 null', s.hl[4] === null && s.hl[5] === null && s.hl[7] === null,
    `4:${s.hl[4]} 5:${s.hl[5]} 7:${s.hl[7]}`);
  ok('Swing/首尾补反向极点',
    s.hl[0] === 1 && s.level[0] === 10 && s.hl[9] === -1 && s.level[9] === 8,
    `0:${s.hl[0]}/${s.level[0]} 9:${s.hl[9]}/${s.level[9]}`);
  ok('Swing/最终 4 个点且高低交替',
    pts.length === 4 && pts.map((p) => p[1]).join(',') === '1,-1,1,-1',
    pts.map((p) => p.join(':')).join(' '));
  ok('Swing/数据不足直接返回空', (() => {
    const e = swingHighsLows(hlBars(rows.slice(0, 5)), 2);
    return e.hl.every((v) => v === null);
  })(), 'n=5 < 3L=6');
}

/* ------------------------------------------------------------- 3. BOS / CHOCH */
{
  // 4 个 swing 点、只触发一次判定（事件落在 lastPositions[-2] = 下标 5）
  const cases = [
    { name: '看涨 BOS', types: [-1, 1, -1, 1], lv: [10, 20, 15, 25], kind: 'BOS', dir: 1, level: 20, breakClose: 21, base: 15 },
    { name: '看涨 CHoCH', types: [-1, 1, -1, 1], lv: [20, 25, 10, 30], kind: 'CHOCH', dir: 1, level: 25, breakClose: 26, base: 15 },
    { name: '看跌 BOS', types: [1, -1, 1, -1], lv: [30, 20, 25, 10], kind: 'BOS', dir: -1, level: 20, breakClose: 15, base: 22 },
    { name: '看跌 CHoCH', types: [1, -1, 1, -1], lv: [20, 15, 25, 10], kind: 'CHOCH', dir: -1, level: 15, breakClose: 10, base: 22 },
  ];
  for (const c of cases) {
    const n = 20;
    const bars = hlBars(new Array(n).fill([c.base + 2, c.base - 2]));
    for (let i = 0; i < n; i += 1) bars[i] = bar(c.base, c.base + 2, c.base - 2, c.base, 1, i * 3600);
    // bullish 从 i+2=7 起找 close > level；bearish 找 close < level
    bars[8] = bar(c.breakClose, Math.max(c.base + 2, c.breakClose + 1),
      Math.min(c.base - 2, c.breakClose - 1), c.breakClose, 1, 8 * 3600);
    const shl = shlOf(n, [[0, c.types[0], c.lv[0]], [5, c.types[1], c.lv[1]],
      [10, c.types[2], c.lv[2]], [15, c.types[3], c.lv[3]]]);
    const out = bosChoch(bars, shl, true);
    const hit = out.find((e) => e.i === 5);
    ok(`BOS/${c.name}`, out.length === 1 && hit && hit.kind === c.kind && hit.dir === c.dir
      && hit.level === c.level && hit.brokenIndex === 8,
    JSON.stringify(out));
  }
  // close_break=false 时用 high/low 判突破
  {
    const n = 20;
    const bars = [];
    for (let i = 0; i < n; i += 1) bars.push(bar(15, 16, 14, 15, 1, i * 3600));
    bars[8] = bar(15, 30, 14, 15, 1, 8 * 3600);  // 收盘没破 20，但 high 破了
    const shl = shlOf(n, [[0, -1, 10], [5, 1, 20], [10, -1, 15], [15, 1, 25]]);
    const byClose = bosChoch(bars, shl, true);
    const byHigh = bosChoch(bars, shl, false);
    ok('BOS/closeBreak 关闭时才用 high 判突破',
      byClose.length === 0 && byHigh.length === 1 && byHigh[0].brokenIndex === 8,
      `close=${byClose.length} high=${byHigh.length}`);
  }
}

/* ------------------------------------------------------------- 4. OB */
{
  const rows = [
    [11, 9], [11, 9], [20, 9], [12, 10], [12, 10], [13, 11],
    [22, 20], [22, 20], [22, 20], [22, 20], [22, 20], [22, 20],
  ];
  const bars = hlBars(rows);
  bars[6] = bar(21, 22, 20, 21, 7, bars[6].t);
  const shl = shlOf(bars.length, [[2, 1, 20]]);
  const out = orderBlocks(bars, shl, false);
  ok('OB/突破 swing high 后生成 1 个看涨订单块', out.length === 1, JSON.stringify(out));
  const b = out[0];
  ok('OB/取区间内最低那根（并列取最后）为盒体',
    b && b.i === 4 && b.dir === 1 && b.top === 12 && b.bottom === 10,
    JSON.stringify(b && { i: b.i, top: b.top, bottom: b.bottom }));
  // 原库：highVolume = v(6)+v(5) = 7+6 = 13，lowVolume = v(4) = 5 → 5/13*100
  ok('OB/强度 = min/max 量 × 100', b && near(b.percentage, (5 / 13) * 100, 1e-4),
    String(b && b.percentage));
  ok('OB/盒体上边界不低于下边界', b && b.top >= b.bottom, `${b && b.top} >= ${b && b.bottom}`);
  ok('OB/未缓解记 null', b && b.mitigatedIndex === null, String(b && b.mitigatedIndex));

  // 第 9 根 low 跌破 bottom → 缓解。原库在「已缓解」之后若 high 再越过 top
  // 会把整个 OB 从结果里删掉，所以后两根必须压在 top=12 以下才能观察到缓解点。
  const bars2 = bars.map((x) => ({ ...x }));
  bars2[9] = bar(9, 12, 5, 9, 10, bars2[9].t);
  bars2[10] = bar(9, 12, 11, 9, 11, bars2[10].t);
  bars2[11] = bar(9, 12, 11, 9, 12, bars2[11].t);
  const out2 = orderBlocks(bars2, shlOf(bars2.length, [[2, 1, 20]]), false);
  ok('OB/回填到底部记录缓解点', out2.length === 1 && out2[0].mitigatedIndex === 8,
    JSON.stringify(out2.map((x) => x.mitigatedIndex)));
}

/* ------------------------------------------------------------- 5. Liquidity */
{
  // maxH=20.05, minL=5 → pip=0.1505；三个高点 20 / 20.05 / 19.9 全落在容差内
  const rows = [
    [19, 5], [20, 18], [19, 17], [20.05, 18], [19, 17],
    [19.9, 18], [19, 17], [19, 17], [19, 17], [19, 17],
  ];
  const bars = hlBars(rows);
  const shl = shlOf(bars.length, [[1, 1, 20], [3, 1, 20.05], [5, 1, 19.9]]);
  const out = liquidity(bars, shl, 0.01);
  ok('Liquidity/等高 swing 聚成一个池', out.length === 1, JSON.stringify(out));
  ok('Liquidity/池位取组内平均', out[0] && near(out[0].level, (20 + 20.05 + 19.9) / 3, 1e-6),
    String(out[0] && out[0].level));
  ok('Liquidity/end 为组内最后一根', out[0] && out[0].end === 5, String(out[0] && out[0].end));
  ok('Liquidity/未被扫过 swept=null', out[0] && out[0].swept === null,
    String(out[0] && out[0].swept));
  ok('Liquidity/单个孤立高点不成池',
    liquidity(bars, shlOf(bars.length, [[1, 1, 20]]), 0.01).length === 0, '仅 1 个候选');
}

/* ------------------------------------------------------------- 6. PreviousHighLow */
{
  const T0 = 1700006400;   // UTC 整点
  const rows = [
    [20, 10], [19, 11], [18, 12], [17, 13],   // 桶 0（1H）
    [21, 14], [25, 15], [22, 16], [23, 17],   // 桶 1
  ];
  const bars = hlBars(rows, T0, 900);   // 每根 15 分钟，4 根一小时
  const d = previousHighLow(bars, '1H', 0);
  ok('PrevHL/第一个周期没有前值', d.high[0] === null && d.low[0] === null,
    `${d.high[0]} ${d.low[0]}`);
  ok('PrevHL/取上一个已完成周期的高低', d.high[4] === 20 && d.low[4] === 10,
    `${d.high[4]} ${d.low[4]}`);
  ok('PrevHL/周期内累计突破后保持 1', d.brokenHigh[4] === 1 && d.brokenHigh[5] === 1,
    `${d.brokenHigh[4]} ${d.brokenHigh[5]}`);
  ok('PrevHL/未跌破前低记 0', d.brokenLow[4] === 0, String(d.brokenLow[4]));
  ok('PrevHL/时区偏移会改变日界分桶', (() => {
    // UTC 14:00~23:00：offset=0 全在同一天（没有前值）；+8 小时后
    // 22:00~次日 07:00 跨过 UTC 00:00，后半天才拿得到前一日高低。
    const day = [];
    for (let i = 0; i < 10; i += 1) day.push(bar(100 + i, 100 + i, i, 100 + i, 1, T0 + 14 * 3600 + i * 3600));
    const a = previousHighLow(day, '1D', 0);
    const b = previousHighLow(day, '1D', 8);
    return a.high.every((v) => v === null) && b.high.some((v) => v !== null);
  })(), 'offset 0 vs 8');
  ok('PrevHL/6 个参考周期都可选', SMC_TIMEFRAMES.length === 6
    && ['1D', '1W', '1M'].every((k) => previousHighLow(bars, k, 0).high.length === bars.length),
  SMC_TIMEFRAMES.join(','));
}

/* ------------------------------------------------------------- 7. Sessions */
{
  // 24 根小时线覆盖 UTC 一整天，h/l 递增便于检查时段累计高低
  const T0 = 1700006400;
  const bars = [];
  for (let i = 0; i < 24; i += 1) {
    bars.push(bar(100 + i, 100 + i, i, 100 + i, 1, T0 + i * 3600));
  }
  const london = sessions(bars, { session: 'London', utcOffset: 0 });
  const sydney = sessions(bars, { session: 'Sydney', utcOffset: 0 });
  const custom = sessions(bars, { session: 'Custom', utcOffset: 0, customStart: 8, customEnd: 16 });
  const count = (d) => d.active.reduce((a, b) => a + b, 0);
  ok('Sessions/常规时段含首尾端点', count(london) === 10, `07:00~16:00 → ${count(london)} 根`);
  ok('Sessions/跨午夜时段', count(sydney) === 10, `21:00~06:00 → ${count(sydney)} 根`);
  ok('Sessions/自定义时段生效', count(custom) === 9, `08:00~16:00 → ${count(custom)} 根`);
  ok('Sessions/时段内累计高低', london.high[16] === 116 && london.low[16] === 7,
    `high=${london.high[16]} low=${london.low[16]}`);
  ok('Sessions/非活跃根不写高低', london.high[0] === 0 && london.low[0] === 0,
    `${london.high[0]} ${london.low[0]}`);
  ok('Sessions/9 个预设齐全', SMC_SESSIONS.length === 9
    && SMC_SESSIONS.every((s) => s.key === 'Custom' || s.start != null),
  SMC_SESSIONS.map((s) => s.key).join(','));
}

/* ------------------------------------------------------------- 8. Retracements */
{
  const n = 12;
  const bars = [];
  for (let i = 0; i < n; i += 1) bars.push(bar(16, 18, 15, 16, 1, i * 3600));
  const shl = shlOf(n, [[3, 1, 20], [7, -1, 10]]);
  const r = retracements(bars, shl);
  ok('Retracement/前 3 段数据不足置 null',
    r.current.slice(0, 9).every((v) => v === null)
    && r.deepest.slice(0, 9).every((v) => v === null)
    && r.direction.slice(0, 9).every((v) => v === null),
  r.current.slice(0, 9).map((v) => (v === null ? 'n' : v)).join(','));
  ok('Retracement/有效段按 (h-top)/(bottom-top) 计算', r.current[9] === 80,
    `current[9]=${r.current[9]}`);
  ok('Retracement/有效段 direction 保留', r.direction[9] === -1, String(r.direction[9]));
  ok('Retracement/三条序列等长', r.current.length === n
    && r.deepest.length === n && r.direction.length === n, String(n));
  ok('Retracement/有效段 deepest >= current', r.current.every((v, i) => v === null
    || (Number.isFinite(r.deepest[i]) && r.deepest[i] >= v)), '逐根检查');
}

/* ------------------------------------------------------------- 9. swing 缓存 */
{
  const rows = new Array(120).fill([12, 8]).map((v, i) => [12 + Math.sin(i / 5) * 2, 8 + Math.sin(i / 5) * 2]);
  const bars = hlBars(rows);
  const a = cachedSwings(bars, 5);
  const b = cachedSwings(bars, 5);
  const c = cachedSwings(bars, 6);
  ok('Swing/同 bars 同周期命中缓存', a === b, 'a === b');
  ok('Swing/周期变化重新计算', c !== a, 'c !== a');
  const shifted = [{ ...bars[0], t: bars[0].t - 3600 }, ...bars];
  ok('Swing/数组长度变化失效', cachedSwings(shifted, 5) !== a, 'prepend 后失效');
  ok('Swing/缓存结果仍可用', cachedSwings(bars, 5) === a, '回到原数组再次命中');
  const tail = bars[bars.length - 1];
  const oldLevel = a.level[a.level.length - 1];
  tail.h += 5;
  tail.l -= 5;
  const changed = cachedSwings(bars, 5);
  ok('Swing/末根同时间戳原地改价也要失效', changed !== a && changed.level[changed.level.length - 1] !== oldLevel,
    '盘中更新末根 high/low 后重新计算');
}

/* ------------------------------------------------------------- 10. 注册表完整性 */
{
  const keys = [
    'SMC_FVG', 'SMC_SWING', 'SMC_BOSCHOCH', 'SMC_OB',
    'SMC_LIQUIDITY', 'SMC_PREVHL', 'SMC_SESSIONS', 'SMC_RETRACEMENT',
  ];
  ok('注册/8 个指标都在 INDICATORS 里', keys.every((k) => INDICATORS[k]),
    keys.filter((k) => !INDICATORS[k]).join(','));
  ok('注册/同一分组且顺序连续', (() => {
    const idx = keys.map((k) => INDICATOR_ORDER.indexOf(k));
    return idx.every((v, i) => v >= 0 && (i === 0 || v === idx[i - 1] + 1))
      && keys.every((k) => INDICATORS[k].group === 'SMC 聪明钱');
  })(), keys.map((k) => INDICATOR_ORDER.indexOf(k)).join(','));
  ok('注册/参数默认值都落在声明区间', keys.every((k) => INDICATORS[k].params.every((p) => {
    if (p.type === 'select') return p.options.some(([v]) => v === p.def);
    return p.def >= p.min && p.def <= p.max;
  })), '逐项检查');
  const rows = new Array(300).fill(0).map((_, i) => [100 + Math.sin(i / 7) * 3 + 1, 100 + Math.sin(i / 7) * 3 - 1]);
  const bars = hlBars(rows);
  let allOk = true;
  const detail = [];
  for (const k of keys) {
    const def = INDICATORS[k];
    const inst = {
      key: k, type: k,
      params: Object.fromEntries(def.params.map((p) => [p.key, p.def])),
      colors: [], visible: true,
    };
    try {
      const c = compileIndicator(bars, inst, 'BTCUSDT');
      const good = c && Array.isArray(c.series) && c.series.length > 0
        && c.series.every((s) => typeof s.type === 'string'
          && (s.values ? s.values.length === bars.length : true));
      if (!good) { allOk = false; detail.push(`${k}:形状不对`); }
      else detail.push(`${k}:${c.series.map((s) => s.type).join('+')}`);
    } catch (e) { allOk = false; detail.push(`${k}:${e.message}`); }
  }
  ok('注册/8 个指标都能编译成可绘制序列', allOk, detail.join(' | '));
  ok('注册/空 bars 不抛错', (() => {
    try {
      return keys.every((k) => {
        const def = INDICATORS[k];
        const inst = { key: k, type: k, params: Object.fromEntries(def.params.map((p) => [p.key, p.def])), colors: [], visible: true };
        return Array.isArray(compileIndicator([], inst, null).series);
      });
    } catch { return false; }
  })(), 'setData([]) 场景');
}

/* --------------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
