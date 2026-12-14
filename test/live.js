/* 实时链路测试：双源价格一致性 + WebSocket 推送 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(100);
    }
    return false;
  };
  const out = {};
  try {
    const tl = window.tradelens;
    const c = tl.charts[0].chart;
    const { Feed } = await import('app://tradelens/js/feed.js');

    // 1) 两个数据源同一根 K 线收盘价是否一致
    const fb = new Feed({ symbol: 'BTCUSDT', interval: '1h', provider: 'binance' });
    const fo = new Feed({ symbol: 'BTCUSDT', interval: '1h', provider: 'gate' });
    const [bb, ob] = await Promise.all([fb.load(50), fo.load(50)]);
    const bl = bb[bb.length - 1];
    const ol = ob[ob.length - 1];
    out.cross = {
      binanceClose: bl.c, okxClose: ol.c,
      diffPct: +(Math.abs(bl.c - ol.c) / bl.c * 100).toFixed(4),
      timeDeltaSec: bl.t - ol.t,
      binanceSorted: bb.every((x, i) => i === 0 || x.t > bb[i - 1].t),
      okxSorted: ob.every((x, i) => i === 0 || x.t > ob[i - 1].t),
    };
    out.cross.pass = out.cross.diffPct < 0.5 && Math.abs(out.cross.timeDeltaSec) <= 3600
      && out.cross.binanceSorted && out.cross.okxSorted;

    // 2) 切到 1m，验证 WebSocket 实时推送
    tl.applyInterval('1m');
    await waitFor(() => c.interval === '1m' && c.bars.length > 100, 20000);
    await waitFor(() => document.querySelector('#connDot').classList.contains('live'), 20000);

    const n0 = c.bars.length;
    const last0 = { ...c.bars[n0 - 1] };
    const t0 = Date.now();
    const ticked = await waitFor(() => {
      const last = c.bars[c.bars.length - 1];
      return c.bars.length > n0 || last.t !== last0.t || last.c !== last0.c || last.h !== last0.h;
    }, 90000);

    const last1 = c.bars[c.bars.length - 1];
    out.ws = {
      pass: ticked,
      latencyMs: Date.now() - t0,
      newBars: c.bars.length - n0,
      barChanged: last1.t !== last0.t || last1.c !== last0.c,
      dotLive: document.querySelector('#connDot').className,
      ohlcSane: last1.h >= Math.max(last1.o, last1.c) - 1e-9 && last1.l <= Math.min(last1.o, last1.c) + 1e-9,
    };

    // 3) 恢复 1h
    tl.applyInterval('1h');
    await waitFor(() => c.interval === '1h' && c.bars.length > 100, 20000);
    out.restored = c.interval;
    return out;
  } catch (e) {
    out.fatal = e.message;
    return out;
  }
})();
