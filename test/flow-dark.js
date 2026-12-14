/* 资金流页暗色主题截图（供 TL_EVAL + TL_SHOT 使用） */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const tl = window.tradelens;
  tl.flow.open();
  for (let i = 0; i < 80 && !tl.flow.getData(); i += 1) await wait(150);
  document.body.classList.add('theme-dark');
  await wait(300);
  tl.flow.drawRRG();
  await wait(300);
  return { ok: true, dark: document.body.classList.contains('theme-dark') };
})();
