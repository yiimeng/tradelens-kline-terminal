/* 资金流页在线刷新验证：走主进程 net:get 直连 Google Sheet（供 TL_EVAL 使用） */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    const page = tl.flow;
    page.open();
    for (let i = 0; i < 80 && !page.getData(); i += 1) await wait(150);
    if (!page.getData()) throw new Error('快照未加载');
    const before = { n: page.getData().items.length, updated: page.getData().updated };

    await page.refresh();
    await wait(300);
    const after = page.getData();
    const rows = page.root.querySelectorAll('.flow-table tbody tr').length;

    return {
      ok: true,
      before,
      after: { n: after.items.length, updated: after.updated },
      risk: Math.round(after.risk.score),
      tableRows: rows,
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
})();
