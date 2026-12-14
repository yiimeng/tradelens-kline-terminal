/* UTC+8 口径单测（LBank / OKX 共用）。
 *
 * 背景：LBank 和 OKX 的日线/周线都按 **UTC+8** 切，币安/Gate 按 UTC 切，差 8 小时。
 * 两边数据一旦碰到一起（缓存是 binance_* 的、又用 LBank 补最新），同一个日历日
 * 就会出现两根 K 线 —— 两根的 t 差 8 小时，按 t 去重根本不认得是同一根。
 *
 * 这里锁三件事：
 *   1) alignLbankTime 把北京口径折到 UTC 边界（日线 / 周线各自的对齐点）
 *   2) alignLbankTime 是**幂等**的 —— 已经对齐的输入必须原样返回，
 *      否则同一条数据被归一两次就会整体漂 8 小时
 *   3) 归一之后，币安的 UTC 数据 + LBank 的北京数据 merge 起来不重复
 *
 * 跑法：node test/unit-lbank-align.mjs
 */
import { alignUtc8Time, alignUtc8Bars } from '../src/js/feed.js';
import { mergeBars } from '../src/js/klcache.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

/* 常量锚点（都是 UTC） */
const UTC_1024 = 1792800000;            // 2026-10-24 00:00 周六
const BJ_1024 = UTC_1024 - 28800;       // 2026-10-23 16:00 = 北京 10-24 00:00
const BJ_1025 = UTC_1024 + 86400 - 28800; // 2026-10-24 16:00 = 北京 10-25 00:00 周日
const MON_1019 = 1792377600;            // 2026-10-19 00:00 周一
const MON_1026 = 1792972800;            // 2026-10-26 00:00 周一

/* --------------------------------------------------- 日线 */
{
  const a = alignUtc8Time(BJ_1024, '1d');
  ok('日线/北京 00:00 折到 UTC 00:00', a === UTC_1024,
    `${BJ_1024} → ${a}（期望 ${UTC_1024}）`);
}

{
  const a = alignUtc8Time(UTC_1024, '1d');
  ok('日线/幂等（已对齐的不许再漂 8 小时）', a === UTC_1024, `${UTC_1024} → ${a}`);
}

{
  const twice = alignUtc8Time(alignUtc8Time(BJ_1024, '1d'), '1d');
  ok('日线/归一两次等于归一一次', twice === UTC_1024, `${twice}`);
}

{
  // 对齐后必须落在 UTC 零点，否则和币安的数据还是对不上
  const bad = [BJ_1024, BJ_1024 + 86400, BJ_1024 + 5 * 86400]
    .map((t) => alignUtc8Time(t, '1d'))
    .filter((t) => t % 86400 !== 0);
  ok('日线/结果都是 UTC 零点', bad.length === 0, bad.length ? `残留 ${bad.join(',')}` : '3 根全对齐');
}

{
  // 不能造出未来时间戳：北京比 UTC 早 8 小时，北京时间刚过零点时那一根
  // 直接 +8h 会落到 UTC 的「明天」
  const todayUtc = Math.floor(Date.now() / 1000 / 86400) * 86400;
  const future = [];
  for (let i = -3; i <= 3; i += 1) {
    const t = alignUtc8Time(BJ_1024 + i * 86400, '1d');
    if (t > todayUtc) future.push(t);
  }
  ok('日线/不产生未来时间戳', future.length === 0, future.length ? `未来 ${future.join(',')}` : '全部 ≤ UTC 今天');
}

/* --------------------------------------------------- 周线 */
{
  // 北京 10-25 是周日，LBank 的这根周线内容是 10-25~10-31，应当归到 10-26 那一周
  const a = alignUtc8Time(BJ_1025, '1w');
  ok('周线/北京周日折到下一周的周一 UTC', a === MON_1026, `${BJ_1025} → ${a}（期望 ${MON_1026}）`);
}

{
  const a = alignUtc8Time(MON_1026, '1w');
  ok('周线/幂等（已经是周一 UTC 就不动）', a === MON_1026, `${MON_1026} → ${a}`);
}

{
  // 连续几周必须严格相差 7 天，否则周线之间会重叠
  const seq = [0, 1, 2, 3].map((i) => alignUtc8Time(BJ_1025 - i * 604800, '1w'));
  const gaps = seq.slice(1).map((v, i) => seq[i] - v);
  ok('周线/相邻周差正好 7 天', gaps.every((g) => g === 604800), gaps.join(','));
}

/* --------------------------------------------------- 分钟/小时 */
{
  const cases = [
    ['1m', 1792800060], ['15m', 1792800900], ['1h', 1792803600], ['4h', 1792886400],
  ];
  const bad = cases.filter(([tf, t]) => alignUtc8Time(t, tf) !== t).map(([tf]) => tf);
  ok('小时级/本来就和 UTC 一致，不该被改动', bad.length === 0, bad.join(',') || '4 个周期全部原样');
}

/* --------------------------------------------------- 跨源合并（核心回归） */
{
  // 币安（UTC）：10-24 ~ 10-27 四根
  const bnc = [0, 1, 2, 3].map((i) => ({
    t: UTC_1024 + i * 86400, o: 100, h: 101, l: 99, c: 100, v: 1,
  }));
  // LBank（北京）：同样这四天，t 全部早 8 小时
  const lb = [0, 1, 2, 3].map((i) => ({
    t: BJ_1024 + i * 86400, o: 100, h: 101, l: 99, c: 100, v: 1,
  }));

  const merged = mergeBars(bnc, alignUtc8Bars(lb, '1d'));
  const bjDates = merged.map((b) => new Date(b.t * 1000).toISOString().slice(0, 10));

  ok('合并/币安 UTC + LBank 北京，同一天不该出现两根',
    merged.length === 4 && new Set(bjDates).size === 4,
    `${merged.length} 根 → ${bjDates.join(' ')}`);

  // 对齐前是什么样，留个对照（说明这个 bug 真会复现）
  const raw = mergeBars(bnc, lb);
  ok('合并/对照：不对齐时确实会变 8 根', raw.length === 8, `${raw.length} 根`);
}

{
  // clamp 可能把两根压到同一个 t，必须去重而不是留两个同 t 的 bar
  const dup = alignUtc8Bars([
    { t: BJ_1024, c: 1 }, { t: BJ_1024, c: 2 },
  ], '1d');
  ok('去重/同一个 t 只留一根且取更新的', dup.length === 1 && dup[0].c === 2,
    `${dup.length} 根, c=${dup[0] && dup[0].c}`);
}

{
  // 清洗不能打乱顺序，图上直接按数组下标画的
  const bars = alignUtc8Bars([
    { t: BJ_1024 + 2 * 86400, c: 3 },
    { t: BJ_1024, c: 1 },
    { t: BJ_1024 + 86400, c: 2 },
  ], '1d');
  const asc = bars.every((b, i) => i === 0 || bars[i - 1].t < b.t);
  ok('清洗/结果按时间升序', asc && bars.length === 3, `${bars.length} 根, 升序=${asc}`);
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
