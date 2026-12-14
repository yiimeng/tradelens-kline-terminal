/* 重复 K 线冒烟：反复切日线/周线（每次都触发「加载 + 补最新」），
 * 检查图上有没有「同一个日历日两根」以及时间戳相位是否统一。
 *
 * 历史 bug：LBank 日线按北京时间切（UTC 16:00）、周线按北京周日切，
 * 和币安缓存的 UTC 口径差 8 小时，merge 后同一天并排两根。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  tl.switchProvider('lbank');
  await wait(600);

  const c = tl.charts[0].chart;
  const STEP = { '1d': 86400, '1w': 604800 };

  const snap = (tf) => {
    const bars = c.bars;
    const step = STEP[tf] || 0;
    const dates = bars.map((b) => new Date(b.t * 1000).toISOString().slice(0, 10));
    const offs = step ? [...new Set(bars.map((b) => b.t % step))] : [];
    return {
      tf,
      n: bars.length,
      dup: dates.length - new Set(dates).size,   // 同一个日历日出现几根多余的
      offs: offs.slice(0, 4),
      last: dates[dates.length - 1] || '-',
    };
  };

  // 反复切：每次都要重新走「补最新」，这是原来会冒出重复的那条路径
  const seq = ['1d', '1w', '1d', '1w', '1d', '1w'];
  const rows = [];
  for (const tf of seq) {
    tl.applyInterval(tf);
    for (let i = 0; i < 40; i += 1) {
      await wait(400);
      if (c.interval === tf && c.bars.length > 0) break;
    }
    await wait(900);
    rows.push(snap(tf));
  }

  const bad = rows.filter((r) => r.dup > 0);
  return {
    provider: tl.state.provider,
    symbol: c.symbol,
    rows,
    ok: bad.length === 0,
    bad: bad.map((b) => `${b.tf}(${b.dup})`),
  };
})();
