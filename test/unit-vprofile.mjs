/* VRVP（可视区间成交量分布）算法单测。
 *
 * 这套算法原来埋在 chart.js 的绘制函数里，只能靠看图猜对错。抽成 vprofile.js 之后
 * 这里逐条钉住口径：均摊、格边界、对数分格、无量 bar 跳过、买卖拆分、POC、价值区。
 *
 * 跑法：node test/unit-vprofile.mjs
 */
import { buildGrid, accumulate, pointOfControl, valueArea } from '../src/js/vprofile.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

const bar = (l, h, c, v, o = null) => ({ t: 0, o: o == null ? c : o, h, l, c, v });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

/* ------------------------------------------------------------- 网格 */
{
  // 线性：100~110 切 10 格，每格 1 块钱
  const g = buildGrid([bar(100, 110, 105, 1)], { rows: 10 });
  const prices = [0, 1, 5, 10].map((k) => g.priceAt(k));
  ok('网格/线性切分等距', near(prices[0], 100) && near(prices[1], 101)
    && near(prices[2], 105) && near(prices[3], 110), prices.join(' '));
}

{
  // binOf(priceAt(k)) 必须回到 k，否则柱子的 y 位置和累积的格对不上
  const g = buildGrid([bar(100, 110, 105, 1)], { rows: 10 });
  const bad = [];
  for (let k = 0; k < 10; k += 1) if (g.binOf(g.priceAt(k)) !== k) bad.push(k);
  ok('网格/binOf 与 priceAt 互逆（线性）', bad.length === 0, bad.length ? `坏格 ${bad}` : '10 格全对');
}

{
  // 对数：100~10000 切 2 格，每格 10 倍
  const g = buildGrid([bar(100, 10000, 500, 1)], { rows: 2, log: true });
  ok('网格/对数按 log10 等分',
    near(g.priceAt(0), 100, 1e-6) && near(g.priceAt(1), 1000, 1e-6) && near(g.priceAt(2), 10000, 1e-6),
    `${g.priceAt(0).toFixed(2)} ${g.priceAt(1).toFixed(2)} ${g.priceAt(2).toFixed(2)}`);
}

{
  const g = buildGrid([bar(100, 10000, 500, 1)], { rows: 4, log: true });
  const bad = [];
  for (let k = 0; k < 4; k += 1) if (g.binOf(g.priceAt(k)) !== k) bad.push(k);
  ok('网格/binOf 与 priceAt 互逆（对数）', bad.length === 0, bad.length ? `坏格 ${bad}` : '4 格全对');
}

{
  // 价格含 0 时不能取对数，必须自动退回线性，否则整张图空白
  const g = buildGrid([bar(0, 100, 50, 1)], { rows: 4, log: true });
  ok('网格/价格 ≤ 0 时对数自动降级为线性', g && g.log === false, g ? `log=${g.log}` : 'null');
}

{
  ok('网格/所有 bar 同价时返回 null', buildGrid([bar(100, 100, 100, 5)], { rows: 10 }) === null);
}

/* ------------------------------------------------------------- 均摊 */
{
  // 网格 100~110 切 10 格（每格 1 块）。一根 100~102 的 bar 只真正覆盖格 0 和格 1：
  //   格 0 [100,101] 重叠 1 块 → 90 × 1/2 = 45
  //   格 1 [101,102] 重叠 1 块 → 45
  //   格 2 [102,103] 重叠 0（最高价正好压在它的下界上）→ 跳过
  // 均摊（每格 1/3）会把格 2 也填满，柱子尾端就鼓出来一块。
  const bars = [bar(100, 102, 101, 90), bar(110, 110, 110, 0)];
  const g = buildGrid(bars, { rows: 10 });
  const acc = accumulate(bars, g);
  ok('加权/首尾格按实际重叠分，不越界多算一格',
    near(acc.total[0], 45) && near(acc.total[1], 45) && near(acc.total[2], 0),
    acc.total.slice(0, 4).map((v) => v.toFixed(1)).join(' '));
}

{
  // 首格只重叠一半：L=100.5、H=102，跨度 1.5 块
  //   格 0 [100,101] 重叠 0.5 → 90 × 0.5/1.5 = 30
  //   格 1 [101,102] 重叠 1.0 → 90 × 1.0/1.5 = 60
  // 用两根没量的 bar 把网格钉死在 100~110（否则 gmin 会变成 100.5，每格不是 1 块）
  const bars = [bar(100.5, 102, 101, 90), bar(100, 100, 100, 0), bar(110, 110, 110, 0)];
  const g = buildGrid(bars, { rows: 10 });
  const acc = accumulate(bars, g);
  ok('加权/半格按比例分（30 / 60）',
    near(acc.total[0], 30) && near(acc.total[1], 60, 1e-6),
    `${acc.total[0].toFixed(1)} / ${acc.total[1].toFixed(1)}`);
}

{
  // 一字板（最高=最低）：没有价格区间，整根落到所在那一格，不能除零
  const bars = [bar(100.5, 100.5, 100.5, 50), bar(110, 110, 110, 0)];
  const g = buildGrid(bars, { rows: 10 });
  const acc = accumulate(bars, g);
  const sum = acc.total.reduce((a, b) => a + b, 0);
  ok('一字板/整根给一格且不除零', near(acc.total[0], 50) && near(sum, 50),
    `格0=${acc.total[0]} 总=${sum}`);
}

{
  // 总量必须守恒：格子之和 == 各 bar 成交量之和
  const bars = [bar(100, 110, 105, 100), bar(102, 108, 106, 50), bar(99, 103, 101, 70)];
  const g = buildGrid(bars, { rows: 20 });
  const acc = accumulate(bars, g);
  const sum = acc.total.reduce((a, b) => a + b, 0);
  ok('均摊/总量守恒', near(sum, 220, 1e-6), `${sum.toFixed(4)} vs 220`);
}

{
  // 价格范围正好压在最高格上时不能越界（binOf 要 clamp 到 rows-1）
  const g = buildGrid([bar(100, 110, 105, 100)], { rows: 5 });
  const acc = accumulate([bar(100, 110, 105, 100)], g);
  ok('均摊/最高价不越界', acc.total.length === 5 && near(acc.total.reduce((a, b) => a + b, 0), 100, 1e-6),
    `${acc.total.length} 格`);
}

/* --------------------------------------------------- 无量 bar 跳过 */
{
  // 以前拿典型价冒充成交量（BTC 8 万 vs 真实量几百），量级差几个数量级，
  // 混进几根没量的 bar 整张分布就废了。现在必须跳过。
  const g = buildGrid([bar(100, 110, 105, 100), bar(100, 110, 105, 0)], { rows: 10 });
  const acc = accumulate([bar(100, 110, 105, 100), bar(100, 110, 105, 0)], g);
  ok('无量/bar 被跳过而不是拿价格凑数',
    acc.usedBars === 1 && acc.skipped === 1 && near(acc.total.reduce((a, b) => a + b, 0), 100, 1e-6),
    `used=${acc.usedBars} skipped=${acc.skipped} sum=${acc.total.reduce((a, b) => a + b, 0)}`);
}

{
  const g = buildGrid([bar(100, 110, 105, 0), bar(101, 109, 105, 0)], { rows: 10 });
  const acc = accumulate([bar(100, 110, 105, 0), bar(101, 109, 105, 0)], g);
  ok('无量/全部没量时 mx=0（调用方据此不画）', acc.mx === 0 && acc.usedBars === 0, `mx=${acc.mx}`);
}

/* ------------------------------------------------------- 报价币计量 */
{
  const b = bar(100, 110, 105, 10);   // 典型价 = 105
  const g = buildGrid([b], { rows: 10 });
  const acc = accumulate([b], g, { quote: true });
  const sum = acc.total.reduce((a, x) => a + x, 0);
  ok('报价币/成交量乘以典型价', near(sum, 10 * 105, 1e-6), `${sum} vs ${10 * 105}`);
}

/* ----------------------------------------------------------- 买卖拆分 */
{
  // 阳线收在 109：买量占比 = (109-100)/(110-100) = 0.9
  const b = bar(100, 110, 109, 100, 100);
  const g = buildGrid([b], { rows: 10 });
  const acc = accumulate([b], g, { delta: true });
  const buySum = acc.buy.reduce((a, x) => a + x, 0);
  const sellSum = acc.sell.reduce((a, x) => a + x, 0);
  ok('delta/阳线绝大部分算买', buySum > sellSum * 5 && near(buySum + sellSum, 100, 1e-6),
    `买 ${buySum.toFixed(1)} 卖 ${sellSum.toFixed(1)}`);
}

{
  // 阴线收在 101：买量占比 = (101-100)/10 = 0.1
  const b = bar(100, 110, 101, 100, 110);
  const g = buildGrid([b], { rows: 10 });
  const acc = accumulate([b], g, { delta: true });
  const buySum = acc.buy.reduce((a, x) => a + x, 0);
  const sellSum = acc.sell.reduce((a, x) => a + x, 0);
  ok('delta/阴线绝大部分算卖', sellSum > buySum * 3 && near(buySum + sellSum, 100, 1e-6),
    `买 ${buySum.toFixed(1)} 卖 ${sellSum.toFixed(1)}`);
}

{
  // 买量占比要精确等于收盘价在 [低, 高] 里的位置，不是「大概偏多」
  const g = buildGrid([bar(100, 110, 109, 100, 100), bar(90, 90, 90, 0)], { rows: 10 });
  const acc = accumulate([bar(100, 110, 109, 100, 100), bar(90, 90, 90, 0)], g, { delta: true });
  const buySum = acc.buy.reduce((a, x) => a + x, 0);
  ok('delta/买量 = 量 ×(收-低)/(高-低)', near(buySum, 90, 1e-6), `${buySum.toFixed(4)} vs 90`);
}

{
  // delta 模式下 mx 取买卖两侧的较大者，柱子才不会溢出宽度
  const b = bar(100, 110, 109, 100, 100);
  const g = buildGrid([b], { rows: 10 });
  const acc = accumulate([b], g, { delta: true });
  const maxBuy = Math.max(...acc.buy);
  const maxSell = Math.max(...acc.sell);
  ok('delta/mx 取两侧最大值', near(acc.mx, Math.max(maxBuy, maxSell), 1e-9), `mx=${acc.mx.toFixed(2)}`);
}

/* ------------------------------------------------------------- POC */
{
  // 100~110 切 10 格；在 105 附近堆大量成交，POC 应该落在那一格
  const bars = [
    bar(100, 101, 100.5, 10),
    bar(104, 106, 105, 500),
    bar(109, 110, 109.5, 10),
  ];
  const g = buildGrid(bars, { rows: 10 });
  const acc = accumulate(bars, g);
  const poc = pointOfControl(acc);
  ok('POC/落在成交最密集的价位', poc && g.priceAt(poc.row) >= 104 && g.priceAt(poc.row) <= 106,
    poc ? `格 ${poc.row} 价 ${g.priceAt(poc.row).toFixed(2)} 量 ${poc.volume}` : 'null');
}

{
  const g = buildGrid([bar(100, 110, 105, 0)], { rows: 10 });
  const acc = accumulate([bar(100, 110, 105, 0)], g);
  ok('POC/没有有效成交量时返回 null', pointOfControl(acc) === null);
}

/* --------------------------------------------------------- 价值区 */
{
  // 造一个中间高、两头低的正态样分布，70% 价值区应包住 POC 且比整体窄
  const bars = [];
  for (let i = 0; i < 100; i += 1) {
    const mid = 105;
    const p = 100 + (i / 100) * 10;
    const w = Math.max(0.2, 6 - Math.abs(p - mid) * 2);   // 越靠近 105 量越大
    bars.push(bar(p - 0.05, p + 0.05, p, w * 10));
  }
  const g = buildGrid(bars, { rows: 20 });
  const acc = accumulate(bars, g);
  const va = valueArea(acc, g, 0.7);
  const poc = pointOfControl(acc);
  ok('价值区/包住 POC 且占比接近 70%',
    va && va.loRow <= poc.row && va.hiRow >= poc.row && va.share >= 0.7 && va.share < 0.95,
    va ? `格 ${va.loRow}~${va.hiRow} 占比 ${(va.share * 100).toFixed(1)}%` : 'null');
}

{
  // 只有一格有量（其余格子靠一根没量的 bar 把价格范围撑开）→ 价值区就是那一格
  const bars = [bar(100, 100.1, 100.05, 100), bar(200, 200, 200, 0)];
  const g = buildGrid(bars, { rows: 10 });
  const acc = accumulate(bars, g);
  const va = valueArea(acc, g, 0.7);
  ok('价值区/单格数据不越界', va && va.loRow === 0 && va.hiRow === 0, va ? `${va.loRow}~${va.hiRow}` : 'null');
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
