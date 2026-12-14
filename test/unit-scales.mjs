/* 时间尺单测：K 线能往回翻多远。
 *
 * 背景（用户反馈）：图上「左拉只能到 2021 年，更早的 K 线拉不出来」。
 * 两个原因叠在一起：
 *   1. clampOffset 把往回的上限卡在「半屏」（-width/barSpacing*0.5），
 *      所以最多只能往回拖半屏，根本到不了第 0 根；
 *   3. 往后（未来）原来能拖到 count*0.75，末根被推出屏幕、画面全白；现改为半屏。
 *   2. 历史加载的触发条件写成 rightOffset + 可见数 > 总数 - 80，
 *      补完一页后这个差值永远不达标，于是只补了一页就停。
 *
 * 跑法：node test/unit-scales.mjs
 */
import { TimeScale } from '../src/js/scales.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/** 造一把尺：1000 根、8px 间距、1196px 宽（和真实窗口一致） */
function mk(count = 1000) {
  const ts = new TimeScale();
  ts.width = 1196;
  ts.barSpacing = 8;
  ts.count = count;
  ts.rightOffset = 14;
  return ts;
}

test('往回拖能一直到第 0 根（旧版卡在半屏，所以 2021 年前的 K 线出不来）', () => {
  const ts = mk();
  // 拖到最左：一次给足像素，让 clamp 生效
  for (let i = 0; i < 40; i += 1) ts.panPixels(2000);
  const from = ts.visibleRange().from;
  return { pass: from === 0, info: `拖到底 from=${from}（要能到 0），rightOffset=${ts.rightOffset.toFixed(1)}` };
});

test('第 0 根停在左边缘附近即可，不用整屏空白', () => {
  const ts = mk();
  for (let i = 0; i < 40; i += 1) ts.panPixels(2000);
  const vis = ts.visibleCount();
  const fromRaw = (ts.count - 1) - (ts.width - ts.barSpacing / 2) / ts.barSpacing + ts.rightOffset;
  // 允许左边缘外留半屏空白，但不能再多
  return { pass: fromRaw >= -vis && fromRaw <= 0, info: `左边缘索引 ${fromRaw.toFixed(1)}（可见 ${vis} 根）` };
});

test('拖到最左后能触发补历史（左边缘离最早一根 < 80）', () => {
  const ts = mk();
  for (let i = 0; i < 40; i += 1) ts.panPixels(2000);
  const from = ts.visibleRange().from;
  return { pass: from < 80, info: `from=${from} < 80 → 会去要更早的 K 线` };
});

test('补进一页后视口不跳（prepend 语义：靠 clampOffset 不改 offset）', () => {
  const ts = mk();
  ts.panPixels(1000);              // 往回拖一些，但还没到极限
  const before = ts.indexAt(0);
  // 模拟 prepend：总数变大，offset 不动 → 视口停在原来那批 K 线上
  ts.count += 688;
  ts.clampOffset();
  const after = ts.indexAt(0);
  return {
    pass: Math.abs(after - before - 688) < 1,
    info: `左边缘索引 ${before.toFixed(0)} → ${after.toFixed(0)}（正好 +688，视口没跳）`,
  };
});

test('往右（未来）最多留半屏：最后一根不会被拖出视口', () => {
  const ts = mk();
  for (let i = 0; i < 40; i += 1) ts.panPixels(-2000);
  const vis = Math.floor(ts.width / ts.barSpacing);
  const max = Math.max(4, Math.floor(vis * 0.5));
  const lastX = ts.x(ts.count - 1);
  // 旧上限是 max(60, count*0.75)=750，末根被推到 x 远小于 0，整张图空白
  return {
    pass: Math.abs(ts.rightOffset - max) < 1e-6 && lastX >= 0 && lastX <= ts.width,
    info: `rightOffset=${ts.rightOffset} 上限=${max} 末根 x=${lastX.toFixed(0)}`,
  };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
