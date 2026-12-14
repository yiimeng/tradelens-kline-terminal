/* 「预览」计划档位单测（src/js/strategyPreview.js）。
 *
 * 关键口径（2026-11-11 审查 A5）：
 *   - 首单是市价单，创建即成交，**不是**挂在图上的加仓线；
 *   - 图上加仓档上限 = MAX_VISIBLE_LEVELS，与实盘预挂档位数同源；
 *   - 止盈按「只持有首单」的含费保本价 ×(1+止盈幅度)。
 * 跑法：node test/unit-strategy-preview.mjs
 */
import { plannedLines, chartPreviewLines } from '../src/js/strategyPreview.js';
import { strategyDefaults, MAX_VISIBLE_LEVELS } from '../src/js/strategies.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const P = (over = {}) => Object.assign(strategyDefaults('martingale'), over);

const kinds = (list) => list.map((l) => l.kind).join(',');
const adds = (list) => list.filter((l) => l.kind === 'add');

/* ---------------------------------------------------- 基本结构 */
{
  const p = P({ feePct: 0, baseOrder: 1000, dropPct: 3, maxLayers: 6 });
  const plan = plannedLines(p, 100);
  ok('首单标记为 base（市价单），价格 = 现价', plan[0].kind === 'base'
    && near(plan[0].price, 100) && near(plan[0].amount, 1000), JSON.stringify(plan[0]));
  ok('共 1 首单 + 5 加仓 + 1 止盈', plan.length === 7 && adds(plan).length === 5
    && plan.filter((l) => l.kind === 'tp').length === 1, kinds(plan));
  ok('加仓2 = 现价×0.97，逐档再乘 0.97',
    near(adds(plan)[0].price, 100 * 0.97) && near(adds(plan)[1].price, 100 * 0.97 ** 2),
    JSON.stringify(adds(plan).map((l) => +l.price.toFixed(4))));
  ok('加仓金额按 layerAmount：2000 / 4000 / 8000',
    near(adds(plan)[0].amount, 2000) && near(adds(plan)[1].amount, 4000)
    && near(adds(plan)[2].amount, 8000));
  ok('fee=0 时止盈 = 现价×(1+止盈%)', near(plan.find((l) => l.kind === 'tp').price, 102));
  ok('计划档位是预览专用（preview=true，不带 orderNo/color）',
    plan.every((l) => l.preview === true && l.orderNo === undefined && l.color === undefined));
}

/* ------------------------------------- 图上画线：首单剔除 + 档位封顶 */
{
  const p = P({ feePct: 0, maxLayers: 6 });
  const drawn = chartPreviewLines(plannedLines(p, 100), MAX_VISIBLE_LEVELS);
  ok('图上不含首单（首单已成交，不挂线）', !drawn.some((l) => l.kind === 'base'), kinds(drawn));
  ok('图上 = 5 加仓 + 1 止盈', adds(drawn).length === 5
    && drawn.filter((l) => l.kind === 'tp').length === 1, kinds(drawn));

  const big = P({ feePct: 0, maxLayers: 200 });
  const bigPlan = plannedLines(big, 100);
  const bigDrawn = chartPreviewLines(bigPlan, MAX_VISIBLE_LEVELS);
  ok(`200 层时图上加仓封顶 ${MAX_VISIBLE_LEVELS} 档 + 1 止盈`,
    adds(bigDrawn).length === MAX_VISIBLE_LEVELS
    && bigDrawn.filter((l) => l.kind === 'tp').length === 1,
    `plan=${adds(bigPlan).length} drawn=${adds(bigDrawn).length}`);
  ok('封顶后保留的是最靠近现价的档位（加仓2 起）',
    near(adds(bigDrawn)[0].price, 100 * 0.97)
    && near(adds(bigDrawn)[MAX_VISIBLE_LEVELS - 1].price, 100 * 0.97 ** MAX_VISIBLE_LEVELS));
}

/* --------------------------------------------------- 边界 */
{
  ok('现价非法时返回空清单',
    plannedLines(P(), NaN).length === 0 && plannedLines(P(), 0).length === 0
    && plannedLines(P(), -1).length === 0);
  const one = plannedLines(P({ maxLayers: 1 }), 100);
  ok('maxLayers=1 时只有首单 + 止盈', one.length === 2 && adds(one).length === 0
    && one[1].kind === 'tp', kinds(one));
  const highFee = plannedLines(P({ feePct: 5, takeProfitPct: 5 }), 100);
  const tp = highFee.find((l) => l.kind === 'tp');
  ok('高费率时止盈价明显高于现价（含费保本）', tp.price > 100 * 1.1, String(tp.price));
  // 跌幅 50% 时第 2 档就是 0，不该出现非法价位
  const deep = plannedLines(P({ dropPct: 50, maxLayers: 6 }), 100);
  ok('跌幅 50% 时价位为 0 的档位被跳过（不会出现 price<=0）',
    deep.every((l) => l.price > 0), JSON.stringify(deep.map((l) => +l.price.toFixed(3))));
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
