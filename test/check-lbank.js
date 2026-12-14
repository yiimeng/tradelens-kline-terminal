(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const snap = () => {
    const c = tl.charts[0].chart;
    return { sym: c.symbol, iv: c.interval, bars: c.bars.length, last: c.bars.length ? c.bars[c.bars.length - 1].c : 0,
      status: (document.querySelector('#connText') || {}).textContent, provider: tl.state.provider };
  };
  const out = [];
  for (const [sym, iv] of [['BTCUSDT', '1h'], ['ETHUSDT', '1d'], ['SOLUSDT', '15m'], ['DOGEUSDT', '4h']]) {
    tl.applySymbol(sym);
    tl.applyInterval(iv);
    let s = null;
    for (let i = 0; i < 20; i += 1) { await wait(500); s = snap(); if (s.bars > 0) break; }
    out.push(s);
  }
  return { cases: out, provider: tl.state.provider };
})();
