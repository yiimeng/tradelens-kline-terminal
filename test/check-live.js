/* 实时更新冒烟：LBank 靠 Feed 轮询。盯 40 秒看最后一根的时间/收盘有没有前进。 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const c = tl.charts[0].chart;
  for (let i = 0; i < 30; i += 1) { await wait(500); if (c.bars.length > 0) break; }

  const snap = () => {
    const b = c.bars[c.bars.length - 1];
    return { n: c.bars.length, t: b.t, tStr: new Date(b.t * 1000).toISOString().slice(5, 16), c: b.c };
  };
  const samples = [];
  for (let i = 0; i < 8; i += 1) { samples.push(snap()); await wait(5000); }

  const lastT = samples[samples.length - 1].t;
  const now = Date.now() / 1000;
  const step = 3600;
  return {
    interval: c.interval,
    provider: tl.state.provider,
    nowStr: new Date().toISOString().slice(5, 16),
    samples,
    distinctCloses: new Set(samples.map((s) => s.c)).size,
    // 最后一根应当是「当前周期的起点」，落后不超过一个周期
    lagPeriods: (now - lastT) / step,
  };
})();
