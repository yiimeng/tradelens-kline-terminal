/* 原生菜单 IPC 联动测试：配合 TL_MENU 使用 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const before = {
    dark: document.body.classList.contains('theme-dark'),
    layout: window.tradelens.state.layout,
  };
  await wait(3000);
  const after = {
    dark: document.body.classList.contains('theme-dark'),
    layout: window.tradelens.state.layout,
  };
  return {
    before,
    after,
    ok: before.dark !== after.dark || before.layout !== after.layout,
  };
})();
