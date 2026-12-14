/* 首屏 K 线冒烟：
 *   1) 当前标的（用户设置里那个）—— 无缓存 + 断网时应快速报错，不能假装实时
 *   2) 切到有缓存历史的标的 —— 必须能借到别的源名下的缓存出图
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const snap = () => {
    const e = tl.charts[0];
    const c = e && e.chart;
    return {
      symbol: c ? c.symbol : null,
      bars: c ? c.bars.length : -1,
      status: (document.querySelector('#connText') || {}).textContent,
      dot: (document.querySelector('#connDot') || {}).className,
    };
  };
  const settle = async (maxSec) => {
    for (let i = 0; i < maxSec * 2; i += 1) {
      await wait(500);
      const s = snap();
      if (s.bars > 0 || /失败|没有取到|连不上/.test(s.status || '')) return s;
    }
    return snap();
  };

  const first = await settle(14);
  tl.applySymbol('BTCUSDT');
  await wait(300);
  const second = await settle(14);

  return { current: first, btc: second, provider: tl.state.provider };
})();
