/* 切周期的完整时间线：每 300ms 记录（状态 / 根数 / 末根），看有没有停在「缓存」上 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const c = tl.charts[0].chart;
  for (let i = 0; i < 30; i += 1) { await wait(500); if (c.bars.length > 0) break; }

  const st = () => {
    const b = c.bars[c.bars.length - 1];
    return {
      s: (document.querySelector('#connText') || {}).textContent,
      n: c.bars.length,
      t: b ? new Date(b.t * 1000).toISOString().slice(5, 16) : '-',
    };
  };
  const lines = [];
  tl.applyInterval('1d');
  for (let i = 0; i < 40; i += 1) {
    await wait(300);
    const x = st();
    lines.push(`${(i * 0.3).toFixed(1)}s ${x.s} n=${x.n} 末=${x.t}`);
  }
  return { now: new Date().toISOString().slice(5, 16), lines };
})();
