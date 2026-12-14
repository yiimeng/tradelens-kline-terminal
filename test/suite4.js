/* 测试套件 4：画线交互（拖拽/锚点/各类工具）、搜索键盘流、自选删除 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(120);
    }
    return false;
  };
  const test = async (name, fn) => {
    try {
      const r = await fn();
      R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
    } catch (e) {
      R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
    }
  };

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const c = tl.charts[0].chart;
    if (!(await waitFor(() => c.bars.length > 200))) throw new Error('行情未就绪');

    // 统一的指针事件注入
    const host = c.host;
    const origCapture = host.setPointerCapture;
    host.setPointerCapture = () => {};
    const rect = () => host.getBoundingClientRect();
    const fire = (type, x, y, id = 1) => {
      const r = rect();
      host.dispatchEvent(new PointerEvent(type, {
        clientX: r.left + x, clientY: r.top + y, bubbles: true, cancelable: true,
        pointerId: id, pointerType: 'mouse', isPrimary: true,
      }));
    };
    const click = (x, y, id = 1) => { fire('pointerdown', x, y, id); fire('pointerup', x, y, id); };

    c.drawings.clear();
    c.setTool(null);

    /* ------------------------------------------------------------ 工具创建 */
    await test('工具/水平线单击即成线', () => {
      const n0 = c.drawings.items.length;
      c.setTool('hline');
      click(400, 220);
      const d = c.drawings.items[c.drawings.items.length - 1];
      return { pass: c.drawings.items.length === n0 + 1 && d.type === 'hline' && d.pts.length === 1 && c.tool === null };
    });
    await test('工具/矩形两点创建（锚点吸附到 K 线中心）', () => {
      c.setTool('rect');
      // 故意点在两根 K 线之间：锚点必须被吸到最近那根的中点上
      click(300.4, 200); click(499.6, 320);
      const d = c.drawings.items[c.drawings.items.length - 1];
      const idx = d.pts.map((p) => c.t2i(p.t));
      const onBar = idx.every((i) => Math.abs(i - Math.round(i)) < 1e-9);
      return {
        pass: d.type === 'rect' && d.pts.length === 2 && onBar,
        info: onBar ? `吸附到第 ${idx[0]} / ${idx[1]} 根` : `锚点索引 ${idx.map((i) => i.toFixed(2)).join(' ')}`,
      };
    });
    await test('工具/测量尺两点创建', () => {
      c.setTool('measure');
      click(320, 240); click(560, 280);
      const d = c.drawings.items[c.drawings.items.length - 1];
      return { pass: d.type === 'measure' && d.pts.length === 2 };
    });
    await test('工具/射线两点创建', () => {
      c.setTool('ray');
      click(340, 300); click(520, 220);
      const d = c.drawings.items[c.drawings.items.length - 1];
      return { pass: d.type === 'ray' && d.pts.length === 2 };
    });
    await test('工具/斐波那契两点创建', () => {
      c.setTool('fib');
      click(360, 180); click(600, 340);
      const d = c.drawings.items[c.drawings.items.length - 1];
      return { pass: d.type === 'fib' && d.pts.length === 2 };
    });
    await test('工具/Esc 取消半成品', () => {
      const n0 = c.drawings.items.length;
      c.setTool('trend');
      click(400, 260);
      const pending = !!c.pending;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { pass: pending && c.pending === null && c.tool === null && c.drawings.items.length === n0 };
    });

    /* ------------------------------------------------------------ 拖拽编辑 */
    await test('拖拽/整体平移不改变形状', () => {
      c.drawings.clear();
      const d = c.drawings.add('trend', [
        { t: c.bars[Math.floor(c.viewCount * 0.3)].t, p: c.bars[Math.floor(c.viewCount * 0.3)].c },
        { t: c.bars[Math.floor(c.viewCount * 0.5)].t, p: c.bars[Math.floor(c.viewCount * 0.5)].c },
      ], '#2962ff');
      const { t2x, p2y } = c.ctxHelpers();
      const ax = t2x(d.pts[0].t); const ay = p2y(d.pts[0].p);
      const bx = t2x(d.pts[1].t); const by = p2y(d.pts[1].p);
      const mx = (ax + bx) / 2; const my = (ay + by) / 2;
      const p0 = d.pts.map((x) => ({ ...x }));
      const dPrice0 = p0[1].p - p0[0].p;
      fire('pointerdown', mx, my, 5);
      fire('pointermove', mx + 40, my + 25, 5);
      fire('pointerup', mx + 40, my + 25, 5);
      const dPrice1 = d.pts[1].p - d.pts[0].p;
      const moved = d.pts[0].t !== p0[0].t && Math.abs(d.pts[0].p - p0[0].p) > 0;
      return { pass: moved && Math.abs(dPrice1 - dPrice0) < 1e-6, info: `Δp=${(d.pts[0].p - p0[0].p).toFixed(4)}` };
    });
    await test('拖拽/锚点只动一个端点', () => {
      const d = c.drawings.items[0];
      c.drawings.selected = d.id;
      const { t2x, p2y } = c.ctxHelpers();
      const ax = t2x(d.pts[0].t); const ay = p2y(d.pts[0].p);
      const p1before = { ...d.pts[1] };
      fire('pointerdown', ax, ay, 6);
      fire('pointermove', ax + 30, ay - 20, 6);
      fire('pointerup', ax + 30, ay - 20, 6);
      const p1same = d.pts[1].t === p1before.t && d.pts[1].p === p1before.p;
      const p0moved = Math.abs(t2x(d.pts[0].t) - (ax + 30)) < 3;
      return { pass: p1same && p0moved, info: `p1 不变=${p1same}, p0 跟手=${p0moved}` };
    });
    await test('拖拽/空白处点击取消选中', () => {
      click(50, c.panes[0].height - 20);
      return { pass: c.drawings.selected === null };
    });

    /* -------------------------------------------------------- 各类命中测试 */
    await test('命中/矩形边框可选中', () => {
      c.drawings.clear();
      const i0 = Math.floor(c.viewCount * 0.3);
      const i1 = Math.floor(c.viewCount * 0.6);
      const d = c.drawings.add('rect', [
        { t: c.bars[i0].t, p: c.bars[i0].c },
        { t: c.bars[i1].t, p: c.bars[i1].c },
      ], '#ff6d00');
      const { t2x, p2y } = c.ctxHelpers();
      const x1 = t2x(d.pts[0].t);
      const y1 = p2y(d.pts[0].p);
      const y2 = p2y(d.pts[1].p);
      const hit = c.drawings.hitTest(x1, (y1 + y2) / 2);
      const miss = c.drawings.hitTest(x1 + 60, (y1 + y2) / 2);
      return { pass: !!hit && hit.id === d.id && !miss, info: `边框命中=${!!hit}, 内部未误判=${!miss}` };
    });
    await test('命中/射线延长段可选中', () => {
      c.drawings.clear();
      const i0 = Math.floor(c.viewCount * 0.25);
      const i1 = Math.floor(c.viewCount * 0.45);
      const d = c.drawings.add('ray', [
        { t: c.bars[i0].t, p: c.bars[i0].c },
        { t: c.bars[i1].t, p: c.bars[i1].c * 1.01 },
      ], '#ab47bc');
      const { t2x, p2y } = c.ctxHelpers();
      const x1 = t2x(d.pts[0].t); const y1 = p2y(d.pts[0].p);
      const x2 = t2x(d.pts[1].t); const y2 = p2y(d.pts[1].p);
      const k = (c.plotW - 20 - x1) / (x2 - x1);
      const hit = c.drawings.hitTest(x1 + (x2 - x1) * k, y1 + (y2 - y1) * k);
      return { pass: !!hit && hit.id === d.id, info: `k=${k.toFixed(2)}` };
    });
    await test('命中/删除键移除选中项', () => {
      const d = c.drawings.items[0];
      c.drawings.selected = d.id;
      const n0 = c.drawings.items.length;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
      return { pass: c.drawings.items.length === n0 - 1 };
    });

    /* ---------------------------------------------------------- 搜索键盘流 */
    await test('搜索/↑↓ 与 Enter 切换品种', async () => {
      document.querySelector('#symTrigger').click();
      const loaded = await waitFor(() => document.querySelectorAll('#searchList .mrow').length > 2, 15000);
      if (!loaded) return { pass: false, info: '列表未加载' };
      const input = document.querySelector('#searchInput');
      input.value = 'ETH';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(1200);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await wait(120);
      const selRow = document.querySelector('#searchList .mrow.sel .sym');
      const expectSym = selRow ? selRow.textContent.trim() : null;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const ok = await waitFor(() => c.symbol === expectSym && c.bars.length > 100, 20000);
      const modalClosed = !document.querySelector('#searchModal').classList.contains('show');
      return { pass: ok && modalClosed, info: `选中 ${expectSym} → 实际 ${c.symbol}, 弹层关闭=${modalClosed}` };
    });

    /* -------------------------------------------------------------- 自选 */
    await test('自选/删除按钮移除条目', async () => {
      const before = tl.state.watchlist.length;
      const row = document.querySelector('#watchlist .wl-row');
      const sym = row.querySelector('.s').textContent.replace('/', '');
      row.querySelector('.rm').click();
      await wait(300);
      const after = tl.state.watchlist.length;
      const gone = !tl.state.watchlist.includes(sym);
      // 还原
      tl.state.watchlist.unshift(sym);
      document.querySelector('#btnAddSym').click();
      await wait(200);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { pass: after === before - 1 && gone, info: `${sym}: ${before} → ${after}` };
    });

    host.setPointerCapture = origCapture;
    c.drawings.clear();
    c.setTool(null);

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
