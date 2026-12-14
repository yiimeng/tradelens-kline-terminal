/* ahr999 宽版浮层：overlay 的 BTC 价格曲线是橙色 (#f59e0b)。
 * 数 canvas 上的橙色像素，没有就是那条线没画出来。 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const page = window.tradelens.flow;
  page.open();
  await wait(600);

  const cards = [...page.root.querySelectorAll('.env-card')];
  const ahr = cards[2];
  if (!ahr) return { ok: false, err: `只找到 ${cards.length} 张 env-card` };

  // 等 ahr 卡片真的出数（ontext 里出现数字），再悬停 —— 数据没到 envCfg.ahr 还是 null
  let cardText = '';
  for (let i = 0; i < 40; i += 1) {
    await wait(500);
    cardText = ahr.textContent;
    if (/\d\.\d/.test(cardText) && !/载入中/.test(cardText)) break;
  }

  ahr.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 500, clientY: 300 }));

  const pop = page.root.querySelector('.etf-pop');
  const countOrange = () => {
    const cv = pop.querySelector('.etf-pop-canvas');
    if (!cv || !cv.width) return -1;
    const g = cv.getContext('2d');
    const { data } = g.getImageData(0, 0, cv.width, cv.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g2, b, a] = [data[i], data[i + 1], data[i + 2], data[i + 3]];
      // #f59e0b = 245,158,11
      if (a > 40 && Math.abs(r - 245) < 40 && Math.abs(g2 - 158) < 40 && Math.abs(b - 11) < 45) n += 1;
    }
    return n;
  };

  let orange = 0;
  let shown = false;
  for (let i = 0; i < 30; i += 1) {
    await wait(400);
    shown = pop.classList.contains('show');
    orange = countOrange();
    if (orange > 80) break;
  }

  const head = pop.querySelector('.etf-pop-head');
  return {
    ok: true,
    cardText: cardText.slice(0, 70),
    shown,
    headText: head.textContent.slice(0, 60),
    ovLabels: [...head.querySelectorAll('.ov')].map((n) => n.textContent),
    bigVal: (pop.querySelector('.etf-pop-big') || {}).textContent,
    orangePixels: orange,
  };
})();
