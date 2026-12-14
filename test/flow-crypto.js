/* 加密板块（第 4 个 tab）验证：切 tab → 等数据 → 点开四张卡看数字
 * 跑法：TL_EVAL=test/flow-crypto.js TL_SHOT=/tmp/tl-crypto.png <Electron> .
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    const page = tl.flow;
    page.open();
    await wait(200);

    const tabs = [...page.root.querySelectorAll('.flow-tab')].map((b) => b.textContent);
    page.setTab('Crypto');

    // 等加密快照（四类数据并发，bitbo 一页 77KB，给它宽一点）
    // 注意别把「读取中…」当成加载完成——那是个 .crypto-msg 占位
    const settled = (n) => n && (n.querySelector('.crypto-tbl')
      || (n.querySelector('.crypto-msg') && !/读取中/.test(n.textContent)));
    let box = null;
    for (let i = 0; i < 160; i += 1) {
      box = page.root.querySelector('.crypto-body');
      if (settled(box)) break;
      await wait(250);
    }
    if (!box) throw new Error('加密板块没渲染出来');

    const cards = [...box.querySelectorAll('.flow-card')].map((c) => c.querySelector('h3').textContent);
    const msgs = [...box.querySelectorAll('.crypto-msg')].map((n) => n.textContent);
    const hero = [...box.querySelectorAll('.crypto-hero-v')].map((n) => n.textContent);
    const rows = box.querySelectorAll('.crypto-tbl tbody tr').length;
    const warn = [...box.querySelectorAll('.crypto-warn')].map((n) => n.textContent);

    // 表格首行（最大的那只基金）用来肉眼核对量级
    const firstRow = [...(box.querySelector('.crypto-tbl tbody tr') || { children: [] }).children]
      .map((td) => td.textContent);

    // 爆仓条：多单在左（绿）、空单在右（红），宽度要跟金额占比一致
    const bars = [...box.querySelectorAll('.crypto-bar')].map((bar) => {
      const segs = [...bar.children].map((i) => ({
        w: i.style.width,
        // 内联 style 里的颜色就是写进去的常量，直接取
        c: i.style.background,
      }));
      return segs;
    });

    return {
      ok: !!box,
      tabs,
      activeTab: page.root.querySelector('.flow-tab.on').textContent,
      equityVisible: page.root.querySelector('.flow-body').style.display !== 'none',
      cards,
      hero,
      tableRows: rows,
      firstRow,
      bars,
      warns: warn,
      unavailable: msgs,
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
})();
