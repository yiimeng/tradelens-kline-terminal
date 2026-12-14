/* 走真实 UI 流程加环境指标：点按钮 → 点 VIX / ahr999 → 记录 toast 与最终序列 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 20 && !window.tradelens; i += 1) await wait(200);
  const tl = window.tradelens;
  const c = tl.charts[0].chart;
  for (let i = 0; i < 30; i += 1) { await wait(500); if (c.bars.length > 0) break; }

  const toasts = [];
  const seen = new Set();
  const grab = () => {
    const t = document.querySelector('.toast.show') || document.querySelector('.toast');
    const s = t ? t.textContent.trim() : '';
    if (s && !seen.has(s)) { seen.add(s); toasts.push(s.slice(0, 80)); }
  };

  // 打开指标弹层，逐个点 VIX / FNG / AHR999
  document.querySelector('#btnIndicators').click();
  await wait(400);
  const wanted = ['VIX', '恐惧贪婪', 'ahr999'];
  const clicked = [];
  for (const name of wanted) {
    const btn = [...document.querySelectorAll('#indPopover .pop-item, .pop-item')]
      .find((n) => n.textContent.trim().startsWith(name));
    if (btn) { btn.click(); clicked.push(name); await wait(600); }
  }
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));

  for (let i = 0; i < 34; i += 1) { await wait(500); grab(); }

  const items = ['VIX', 'FNG', 'AHR999'].map((k) => {
    const comp = (c.compiled || []).find((x) => x.type === k);
    if (!comp) return { key: k, missing: true };
    const s = (comp.series || [])[0] || {};
    return { key: k, label: s.label, nonNull: (s.values || []).filter((v) => v != null).length };
  });
  return { clicked, toasts, items };
})();
