/* 数字格式化单测：重点是「成交数量」的口径。
 *
 * 背景：成交表当初拿 fmtVol（成交量格式化）去显示币的个数，
 * 0.07474403 BTC 会显示成 "0.07"（数量错 6%），大数量还会加 K/M 后缀，
 * 于是界面上「数量 × 价格」永远对不上成交额，看着就像成交单算错了。
 *
 * 跑法：node test/unit-util.mjs
 */
import { fmtQty, fmtVol, fmtPrice } from '../src/js/util.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const tests = [];
const add = (name, fn) => tests.push({ name, fn });

/* ---------------------------------------------------------------- 用例 */

add('成交数量/小数币种保留足够有效数字（BTC 0.0747 不能变 0.07）', () => {
  const s = fmtQty(0.07474403);
  const back = Number(s);
  return {
    pass: s !== '0.07' && near(back, 0.07474403, 5e-7),
    info: `fmtQty(0.07474403) = "${s}" → 还原 ${back}`,
  };
});

add('成交数量/数量×价格 与成交额对得上（误差 < 0.01%）', () => {
  const cases = [
    [0.07474403, 60089.26],
    [1.22049243, 1522.87],
    [43.46728817, 60.9],
    [147.05469819, 100.74],
    [0.00123457, 80234.5],
    [2.5, 0.08123],
  ];
  const bad = cases.filter(([q, p]) => Math.abs(Number(fmtQty(q)) * p - q * p) / (q * p) > 1e-4);
  return {
    pass: bad.length === 0,
    info: bad.length ? `对不上: ${bad.map(([q]) => q).join(',')}` : `${cases.length} 组全部对得上`,
  };
});

add('成交数量/不做 K/M 缩写（2000 个币就是 2000）', () => {
  const a = fmtQty(2000);
  const b = fmtQty(12500.5);
  const c = fmtQty(100000);
  return {
    pass: !/[KMB]/.test(a + b + c) && Number(a) === 2000,
    info: `2000→"${a}" · 12500.5→"${b}" · 100000→"${c}"`,
  };
});

add('成交数量/整数不带尾随 0', () => {
  return { pass: fmtQty(5) === '5' && fmtQty(0.5) === '0.5' && fmtQty(0.074744) === '0.074744', info: `5→"${fmtQty(5)}" 0.5→"${fmtQty(0.5)}" 0.074744→"${fmtQty(0.074744)}"` };
});

add('成交数量/异常输入不炸', () => {
  const vals = [null, undefined, NaN, Infinity, -Infinity, 0];
  const out = vals.map((v) => fmtQty(v));
  return { pass: out.every((s) => typeof s === 'string' && s.length > 0), info: out.join(' | ') };
});

add('对比/成交量仍按 K/M/B 缩写（fmtVol 没被改坏）', () => {
  return {
    pass: fmtVol(1500) === '1.50K' && fmtVol(2.5e6) === '2.50M' && fmtVol(0.07474403) === '0.07',
    info: `1500→"${fmtVol(1500)}" 2.5e6→"${fmtVol(2.5e6)}"`,
  };
});

add('价格/按自身量级取小数位（BTC 2 位、DOGE 5 位）', () => {
  const btc = fmtPrice(60089.26);
  const doge = fmtPrice(0.08123);
  return {
    pass: /60,089\.26/.test(btc) && /0\.08123/.test(doge),
    info: `BTC→"${btc}" DOGE→"${doge}"`,
  };
});

/* ----------------------------------------------------------- 运行 */

for (const t of tests) {
  try {
    const r = await t.fn();
    R.push({ name: t.name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name: t.name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
}

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
