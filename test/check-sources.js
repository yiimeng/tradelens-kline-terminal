/* 数据源切换冒烟：币安 / OKX 各自拉 K 线 + WS，检查
 *   1) 能不能出图（根数、末根时间、落后几个周期）
 *   2) 日线/周线的时间戳口径（必须 UTC 零点 / 周一 UTC，否则会同一天两根）
 *   3) WebSocket 有没有真的连上（readyState === 1）
 * OKX 的坑是 bar 名大小写（1D/1W）和返回倒序，这里用「末根是不是最新」来兜。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const cur = () => tl.charts[0].chart;   // 切 provider 后对象可能重建，别缓存引用

  const STEP = { '1h': 3600, '1d': 86400, '1w': 604800 };
  const rows = [];

  const snap = (pid, tf) => {
    const c = cur();
    const bars = c.bars;
    const b = bars[bars.length - 1];
    const step = STEP[tf] || 3600;
    // 日线/周线按「日历日」判重；小时级按 t 本身判重（一天 24 根本来就不算重复）
    const keys = (tf === '1d' || tf === '1w')
      ? bars.map((x) => new Date(x.t * 1000).toISOString().slice(0, 10))
      : bars.map((x) => x.t);
    const phase = tf === '1d' ? new Set(bars.map((x) => x.t % 86400))
      : tf === '1w' ? new Set(bars.map((x) => x.t % 604800)) : new Set();
    let ws = null;
    try {
      const feed = tl.charts[0].feed;
      ws = feed && feed.ws ? feed.ws.readyState : null;
    } catch { ws = null; }
    return {
      pid,
      tf,
      n: bars.length,
      last: b ? new Date(b.t * 1000).toISOString().slice(5, 16) : '-',
      close: b ? b.c : 0,
      lag: b ? +((Date.now() / 1000 - b.t) / step).toFixed(2) : -1,
      dup: keys.length - new Set(keys).size,
      phase: [...phase].slice(0, 3),
      ws,
      status: (document.querySelector('#connText') || {}).textContent,
      src: (document.querySelector('#srcText') || {}).textContent,
    };
  };

  for (const pid of ['binance', 'okx']) {
    tl.switchProvider(pid);
    await wait(1500);
    for (const tf of ['1h', '1d', '1w']) {
      tl.applyInterval(tf);
      for (let i = 0; i < 50; i += 1) {
        await wait(400);
        if (cur().interval === tf && cur().bars.length > 0) break;
        if (/失败|连不上|没有取到/.test((document.querySelector('#connText') || {}).textContent || '')) break;
      }
      await wait(1600);   // 给 WS 握手的余量（币安 ~0.9s）
      rows.push(snap(pid, tf));
    }
  }
  return { rows, provider: tl.state.provider, symbol: cur().symbol, interval: cur().interval };
})();
