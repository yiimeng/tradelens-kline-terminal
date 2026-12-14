/* 资金流页截图辅助：打开页面并滚动到指定区块（供 TL_EVAL + TL_SHOT 使用）
 * 环境变量 TL_FLOW_SCROLL: 'bottom' | 'sectors' | 像素值
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const tl = window.tradelens;
  tl.flow.open();
  for (let i = 0; i < 80 && !tl.flow.getData(); i += 1) await wait(150);
  await wait(500);
  const body = tl.flow.root.querySelector('.flow-body');
  const mode = (window.__TL_SCROLL_MODE || 'bottom');
  if (mode === 'bottom') body.scrollTop = body.scrollHeight;
  else if (mode === 'sectors') {
    const el = tl.flow.root.querySelector('.sector-card');
    if (el) body.scrollTop = el.offsetTop - 8;
  } else body.scrollTop = Number(mode) || 0;
  await wait(260);
  return { ok: true, scrollTop: body.scrollTop, scrollHeight: body.scrollHeight };
})();
