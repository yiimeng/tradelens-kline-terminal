/* 资金流页 ETF 悬停迷你 K 线验证
 * 跑法：TL_EVAL=test/flow-mini.js TL_SHOT=/tmp/tl-mini.png <Electron> .
 *
 * 之前的 Yahoo 源在国内必挂，浮层只会显示「无数据」。现在改走新浪美股日线。
 * 这里不只看浮层有没有出来，还要确认 canvas 上真的画了东西（有非透明像素）。
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const canvasPainted = (cv) => {
    try {
      const g = cv.getContext('2d');
      const { data } = g.getImageData(0, 0, cv.width, cv.height);
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) n += 1;
      return n;
    } catch { return -1; }
  };
  try {
    const page = window.tradelens.flow;
    page.open();
    await wait(300);

    // 等表格出来；要挑「纯代码」那一类节点（风险偏好/板块也挂了 .etf-hover）
    let cell = null;
    for (let i = 0; i < 80; i += 1) {
      const all = [...page.root.querySelectorAll('.etf-hover')];
      cell = all.find((n) => /^[A-Z]{2,6}$/.test(n.textContent.trim()));
      if (cell) break;
      await wait(150);
    }
    if (!cell) return { ok: false, error: '没找到可悬停的 ETF 代码单元格' };

    const ticker = cell.textContent.trim();
    cell.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: 400, clientY: 300 }));
    await wait(200);
    const pop = page.root.querySelector('.etf-pop');
    const shown = pop && pop.classList.contains('show');
    const loadingText = pop ? pop.textContent : '';

    // 等数据回来。判断依据是 head 里出现涨跌幅（±数字）——那是 setEtfHead 拿到
    // bars 之后才补上去的，比「canvas 有像素」可靠（「加载中…」几个字也是像素）。
    let painted = 0;
    let head = '';
    for (let i = 0; i < 60; i += 1) {
      await wait(200);
      head = pop.querySelector('.etf-pop-head').textContent;
      painted = canvasPainted(pop.querySelector('.etf-pop-canvas'));
      if (/[+-]\d/.test(head)) break;
    }

    return {
      ok: true,
      ticker,
      shown,
      head,
      hasChange: /[+-]\d/.test(head),
      stats: pop.querySelector('.etf-pop-stats').textContent.slice(0, 80),
      paintedPixels: painted,
      hadLoading: /加载中|无数据|数据源不可用/.test(loadingText),
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
})();
