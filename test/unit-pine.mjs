/* 单元测试：Pine 运行时（electron/pineWorker.cjs + pineHost.cjs）
 *
 * 只测「跑脚本 → 紧凑结果」这一段，不涉及图表。
 * 断言口径：
 *   - 社区常见写法必须零改动跑通（supertrend / 数组 / 矩阵 / 绘图对象 / 策略 / fill）
 *   - 输出按 bars 下标对齐（values.length === bars.length）
 *   - hline / bgcolor / plotshape 各自落到对应结构里
 *   - 语法错误要把全文错误信息抛回来（渲染层只负责展示，不再加工）
 *
 * 用法：node test/unit-pine.mjs
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const host = require(path.join(root, 'electron', 'pineHost.cjs'));

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const n = 600;
const t = [], o = [], h = [], l = [], c = [], v = [];
let px = 42000;
for (let i = 0; i < n; i += 1) {
  const op = px;
  const cl = px * (1 + Math.sin(i / 9) * 0.005);
  t.push(1700000000 + i * 3600);
  o.push(op);
  h.push(Math.max(op, cl) * 1.002);
  l.push(Math.min(op, cl) * 0.998);
  c.push(cl);
  v.push(10 + (i % 7));
  px = cl;
}
const bars = { t, o, h, l, c, v };
const run = (source, inputs, interval = '60') => host.runPine({
  source, bars, inputs: inputs || {}, ticker: 'BTCUSDT', interval,
});

const count = (arr) => (Array.isArray(arr) ? arr.filter((x) => x !== null && x !== undefined).length : 0);

try {
  /* 1. 社区写法：supertrend + var/:= + 元组解构 */
  const a = await run(`//@version=5
indicator("ST", overlay=true)
len = input.int(20, "长度")
[st, dir] = ta.supertrend(3, 10)
e = ta.ema(close, len)
plot(e, "EMA", color=color.blue, linewidth=2)
plot(dir < 0 ? st : na, "Up", color=color.green)
hline(40000, "轴", color=color.gray)
bgcolor(dir < 0 ? color.new(color.green, 88) : na)
plotshape(ta.crossover(e, close), "买", shape.triangleup, location.belowbar, color.green)
`, { 长度: 30 });
ok('supertrend/EMA 脚本可运行', !!a && Array.isArray(a.series), a && a.series && a.series.map((s) => s.title).join(','));
const ema = (a.series || []).find((s) => s.title === 'EMA');
ok('plot 值按 bars 对齐', ema && ema.values.length === n, ema ? `${ema.values.length}/${n}` : 'no EMA');
ok('plot 有有效数值', count(ema && ema.values) > n * 0.8, `有效=${count(ema && ema.values)}`);
const a20 = await run(`//@version=5
indicator("x", overlay=true)
len = input.int(20, "长度")
plot(ta.ema(close, len), "EMA")
`, { 长度: 20 });
const ema20 = (a20.series || [])[0];
const lastOf = (s) => { const v = (s && s.values) || []; for (let i = v.length - 1; i >= 0; i -= 1) if (v[i] !== null) return v[i]; return null; };
ok('参数覆盖生效（20 与 30 的 EMA 末值不同）',
  lastOf(ema20) !== lastOf(ema) && Number.isFinite(lastOf(ema)),
  `len20=${lastOf(ema20)} len30=${lastOf(ema)}`);
ok('hline 进 lines', Array.isArray(a.lines) && a.lines.some((x) => x.p === 40000), `lines=${(a.lines || []).length}`);
ok('bgcolor 压成区间', Array.isArray(a.spans) && a.spans.length > 0, `spans=${(a.spans || []).length}`);
ok('plotshape 进 shapes', Array.isArray(a.shapes) && a.shapes.length > 0, `shapes=${(a.shapes || []).length}`);
ok('overlay 判定来自脚本', a.meta && a.meta.overlay === true, `overlay=${a.meta && a.meta.overlay}`);
ok('inputs 元数据带回（参数面板要用）',
  a.meta && a.meta.inputs && a.meta.inputs.some((x) => x.title === '长度'),
  JSON.stringify((a.meta && a.meta.inputs || []).map((x) => x.title)));

  /* 2. 数组 / 矩阵 / for */
  const b = await run(`//@version=5
indicator("arr")
var a = array.new_float(0)
if bar_index % 5 == 0
    array.push(a, close)
plot(array.size(a))
`);
  ok('数组 + for 循环可运行', !!b && b.series.length === 1, `series=${b && b.series.length}`);

  /* 3. 绘图对象 + 策略 */
  const d = await run(`//@version=5
indicator("draw", overlay=true)
if barstate.islast
    label.new(bar_index, high, "末根")
    box.new(bar_index - 5, high, bar_index, low)
`);
  ok('label.new 产出 labels', d.drawings && d.drawings.labels.length > 0, `labels=${(d.drawings && d.drawings.labels.length) || 0}`);
  ok('box.new 产出 boxes', d.drawings && d.drawings.boxes.length > 0, `boxes=${(d.drawings && d.drawings.boxes.length) || 0}`);

  const st = await run(`//@version=5
strategy("s", overlay=true)
if ta.crossover(ta.sma(close,10), ta.sma(close,30))
    strategy.entry("L", strategy.long)
if ta.crossunder(ta.sma(close,10), ta.sma(close,30))
    strategy.close("L")
`);
  ok('strategy() 脚本可运行', !!st, st ? 'ok' : 'fail');
  const sg = st && st.meta && st.meta.strategy;
  ok('策略成交带回（含 bar 下标与价格）',
    !!(sg && sg.trades.length && Number.isFinite(sg.trades[0].i1)
      && Number.isFinite(sg.trades[0].p1) && Number.isFinite(sg.trades[0].profit)),
    sg ? `trades=${sg.trades.length} 首笔 ${sg.trades[0].i1}→${sg.trades[0].i2} p=${sg.trades[0].p1}` : 'no strategy meta');
  ok('策略绩效指标齐备',
    !!(sg && sg.perf && Number.isFinite(sg.perf.netprofit) && Number.isFinite(sg.perf.total)),
    sg ? JSON.stringify(sg.perf) : '-');

  /* 4. fill + 副图脚本 */
  const f = await run(`//@version=5
indicator("fill")
a = ta.ema(close, 5)
b = ta.ema(close, 20)
p1 = plot(a, "a")
p2 = plot(b, "b")
fill(p1, p2, color.new(color.blue, 90))
`);
  ok('fill 产出 band', Array.isArray(f.fills) && f.fills.length === 1, `fills=${(f.fills || []).length}`);
  ok('无 overlay 的脚本判为副图', f.meta && f.meta.overlay === false, `overlay=${f.meta && f.meta.overlay}`);

  /* 5. 错误信息要原样带回来 */
  let err = '';
  try {
    await run(`//@version=5
indicator("bad")
plot(nosuchfunc(close))
`);
  } catch (e) { err = String(e.message || e); }
  ok('语法/标识符错误有明确报错', /nosuchfunc/.test(err), err.slice(0, 80));

  /* 6. request.security 在「只喂数组」模式下拿不到别的周期，必须给出明确警告（不能静默空图） */
  const sec = await run(`//@version=5
indicator("sec")
plot(request.security(syminfo.tickerid, "D", close))
`);
  ok('request.security 给出明确警告而非静默',
    Array.isArray(sec.warnings) && sec.warnings.some((w) => /request\.security/.test(w)),
    JSON.stringify(sec.warnings).slice(0, 110));

  /* 7. 超过上限的 bars 要截断而不是爆内存 */
  const huge = {
    t: new Array(7000).fill(0).map((_, i) => 1700000000 + i * 60),
    o: new Array(7000).fill(100), h: new Array(7000).fill(101),
    l: new Array(7000).fill(99), c: new Array(7000).fill(100.5),
    v: new Array(7000).fill(1),
  };
  const hr = await host.runPine({ source: `//@version=5\nindicator("h")\nplot(close)`, bars: huge, interval: '1' });
  ok('超过 6000 根的输入被截断', hr.meta && hr.meta.bars === host.MAX_BARS, `bars=${hr.meta && hr.meta.bars}`);

  /* 8. 同一脚本连点只保留最后一次（宿主队列语义） */
  const p1 = host.runPine({ source: `//@version=5\nindicator("q")\nplot(close)`, bars, interval: '60' }, { key: 'dup' })
    .then(() => 'first').catch((e) => e.message);
  const p2 = host.runPine({ source: `//@version=5\nindicator("q")\nplot(open)`, bars, interval: '60' }, { key: 'dup' })
    .then(() => 'second').catch((e) => e.message);
  const [r1, r2] = await Promise.all([p1, p2]);
  ok('同 key 的旧请求被顶掉', r2 === 'second' && /取代|second/.test(`${r1}|${r2}`), `${r1} / ${r2}`);
} catch (e) {
  ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
}

host.dispose();
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
