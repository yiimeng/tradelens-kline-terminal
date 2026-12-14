/* 自动化测试套件：在页面内运行，返回结构化报告
 * 用法：TL_EVAL=test/suite.js TL_SHOT=/tmp/x.png electron .
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(150);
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
  const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const c = tl.charts[0].chart;
    const ready = await waitFor(() => c.bars.length > 200);
    if (!ready) throw new Error('行情未就绪 bars=' + c.bars.length);

    /* ---------------------------------------------------------- 数据完整性 */
    await test('数据/根数≥500', () => ({ pass: c.bars.length >= 500, info: c.bars.length }));
    await test('数据/时间严格升序且不重复', () => {
      let bad = 0;
      for (let i = 1; i < c.bars.length; i += 1) if (c.bars[i].t <= c.bars[i - 1].t) bad += 1;
      return { pass: bad === 0, info: `逆序 ${bad}` };
    });
    await test('数据/OHLC 合法', () => {
      let bad = 0;
      for (const b of c.bars) {
        if (!(b.h >= Math.max(b.o, b.c) - 1e-9)) bad += 1;
        else if (!(b.l <= Math.min(b.o, b.c) + 1e-9)) bad += 1;
        else if (!(b.h >= b.l)) bad += 1;
      }
      return { pass: bad === 0, info: `异常 ${bad}` };
    });
    await test('数据/成交量非负', () => ({ pass: c.bars.every((b) => b.v >= 0) }));
    await test('数据/最新K线时间接近当前', async () => {
      // 首屏可能先画本地缓存，后台更新尚未完成；给无感刷新留出时间再判定，
      // 避免把正常的缓存优先启动误报成行情不更新。\n      const interval = c.intervalSeconds();\n      const deadline = Date.now() + 15000;\n      let gap = Infinity;\n      while (Date.now() < deadline) {\n        gap = Date.now() / 1000 - c.bars[c.bars.length - 1].t;\n        if (gap < interval * 3) break;\n        await wait(250);\n      }\n      return { pass: gap < interval * 3, info: `gap=${Math.round(gap)}s` };
    });

    /* ------------------------------------------------------------ 指标数学 */
    const ind = await import('app://tradelens/js/indicators.js');
    await test('指标/sma 手算对齐', () => {
      const out = ind.sma([1, 2, 3, 4, 5], 3);
      const want = [null, null, 2, 3, 4];
      return { pass: out.every((v, i) => (want[i] === null ? v === null : near(v, want[i]))), info: JSON.stringify(out) };
    });
    await test('指标/ema 用 SMA 播种', () => {
      const out = ind.ema([1, 2, 3, 4, 5], 3);
      // seed=2 @i2, k=0.5 → i3=3, i4=4
      return { pass: out[0] === null && out[1] === null && near(out[2], 2) && near(out[3], 3) && near(out[4], 4), info: JSON.stringify(out) };
    });
    await test('指标/rma Wilder 平滑', () => {
      const out = ind.rma([1, 2, 3, 4, 5], 3);
      // seed=2 @i2 → i3=(2*2+4)/3=2.6667, i4=(2.6667*2+5)/3=3.4444
      return { pass: near(out[2], 2) && near(out[3], 8 / 3, 1e-9) && near(out[4], 31 / 9, 1e-9), info: JSON.stringify(out) };
    });
    await test('指标/stdev 用总体口径', () => {
      const out = ind.stdev([1, 2, 3], 3);
      return { pass: near(out[2], Math.sqrt(2 / 3), 1e-9), info: String(out[2]) };
    });
    await test('指标/编译结果长度对齐 bars', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'MA', params: { length: 20 }, colors: [] });
      return { pass: comp.series[0].values.length === c.bars.length, info: `${comp.series[0].values.length}/${c.bars.length}` };
    });
    await test('指标/MA 前导 null 数量正确', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'MA', params: { length: 20 }, colors: [] });
      const v = comp.series[0].values;
      const lead = v.findIndex((x) => x !== null);
      return { pass: lead === 19, info: `lead=${lead}` };
    });
    await test('指标/BOLL 上中下有序', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'BOLL', params: { length: 20, mult: 2 }, colors: [] });
      const up = comp.series[0].values; const mid = comp.series[1].values; const dn = comp.series[2].values;
      let bad = 0;
      for (let i = 0; i < up.length; i += 1) {
        if (up[i] === null) continue;
        if (!(up[i] >= mid[i] && mid[i] >= dn[i])) bad += 1;
      }
      return { pass: bad === 0, info: `异常 ${bad}` };
    });
    await test('指标/RSI 落在 0~100', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'RSI', params: { length: 14 }, colors: [] });
      const v = comp.series[0].values.filter((x) => x !== null);
      return { pass: v.length > 0 && v.every((x) => x >= 0 && x <= 100), info: `${v.length} 个有效值` };
    });
    await test('指标/MACD hist = dif - dea', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'MACD', params: { fast: 12, slow: 26, signal: 9 }, colors: [] });
      const hist = comp.series[0].values; const dif = comp.series[1].values; const dea = comp.series[2].values;
      let bad = 0; let checked = 0;
      for (let i = 0; i < hist.length; i += 1) {
        if (hist[i] === null) continue;
        checked += 1;
        if (!near(hist[i], dif[i] - dea[i], 1e-9)) bad += 1;
      }
      return { pass: bad === 0 && checked > 100, info: `${checked} 点，异常 ${bad}` };
    });
    await test('指标/VOL 等于原始成交量', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'VOL', params: { maLength: 0 }, colors: [] });
      const v = comp.series[0].values;
      return { pass: v.every((x, i) => near(x, c.bars[i].v, 1e-9)) };
    });

    await test('指标/VOL 贴主图底部（pane=main + overlay），不单独开副图', () => {
      const comp = ind.compileIndicator(c.bars, { key: 'k', type: 'VOL', params: { maLength: 20 }, colors: [] });
      const inst = c.addIndicator('VOL');
      const subPanes = c.panes.filter((p) => p.kind === 'sub').length;
      const inMain = c.panes[0].series.some((s) => s.overlay > 0);
      c.removeIndicator(inst.key);
      return {
        pass: comp.pane === 'main' && comp.series.every((s) => s.overlay > 0) && subPanes === 0 && inMain,
        info: `pane=${comp.pane} overlay=${comp.series[0].overlay} 副图 ${subPanes} 个`,
      };
    });

    await test('指标/VOL 不参与价格刻度（量再大也压不扁 K 线）', () => {
      const inst = c.addIndicator('VOL');
      const last = c.bars[c.bars.length - 1];
      const saved = last.v;
      last.v = 1e12;              // 造一个比价格大好几个数量级的量
      c.rebuildIndicators();
      c._layout();
      c.render();
      const hi = c.bars.slice(-200).reduce((m, b) => Math.max(m, b.h), 0);
      const max = c.panes[0].scale.max;
      last.v = saved;
      c.rebuildIndicators();
      c._layout();
      c.removeIndicator(inst.key);
      // 价格上限必须还贴着 K 线最高价；若叠加序列参与了 fit，这里会变成 1e12 量级
      return { pass: max < hi * 1.6, info: `价格上限 ${max.toFixed(1)} / K 线最高 ${hi.toFixed(1)}（量临时设成 1e12）` };
    });

    /* --------------------------------------------------------- 坐标与交互 */
    await test('交互/缩放锚点稳定', () => {
      const x = Math.round(c.plotW * 0.4);
      const before = c.timeScale.indexAt(x);
      c.timeScale.zoomAt(x, 1.25);
      const after = c.timeScale.indexAt(x);
      c.timeScale.zoomAt(x, 1 / 1.25);
      return { pass: Math.abs(before - after) < 0.02, info: `Δ=${(after - before).toFixed(4)}` };
    });
    await test('交互/缩放改变 barSpacing 且受上下限约束', () => {
      const s0 = c.timeScale.barSpacing;
      c.timeScale.zoomAt(200, 1.5);
      const s1 = c.timeScale.barSpacing;
      for (let i = 0; i < 40; i += 1) c.timeScale.zoomAt(200, 0.5);
      const sMin = c.timeScale.barSpacing;
      for (let i = 0; i < 40; i += 1) c.timeScale.zoomAt(200, 2);
      const sMax = c.timeScale.barSpacing;
      c.timeScale.barSpacing = s0;
      return {
        pass: s1 > s0 && sMin >= c.timeScale.minSpacing - 1e-9 && sMax <= c.timeScale.maxSpacing + 1e-9,
        info: `${s0}→${s1}, min=${sMin}, max=${sMax}`,
      };
    });
    await test('交互/拖拽平移改变视口', () => {
      const host = c.host;
      const orig = host.setPointerCapture;
      host.setPointerCapture = () => {};
      const r = host.getBoundingClientRect();
      const off0 = c.timeScale.rightOffset;
      const mk = (type, x, y) => new PointerEvent(type, {
        clientX: r.left + x, clientY: r.top + y, bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      });
      host.dispatchEvent(mk('pointerdown', 400, 200));
      host.dispatchEvent(mk('pointermove', 500, 200));
      host.dispatchEvent(mk('pointerup', 500, 200));
      host.setPointerCapture = orig;
      const off1 = c.timeScale.rightOffset;
      return { pass: Math.abs(off1 - off0) > 1, info: `${off0.toFixed(2)} → ${off1.toFixed(2)}` };
    });
    await test('交互/拖价格轴切换为手动缩放', () => {
      const host = c.host;
      const orig = host.setPointerCapture;
      host.setPointerCapture = () => {};
      const r = host.getBoundingClientRect();
      const scale = c.panes[0].scale;
      scale.resetAuto();
      const mk = (type, x, y) => new PointerEvent(type, {
        clientX: r.left + x, clientY: r.top + y, bubbles: true, cancelable: true, pointerId: 2, pointerType: 'mouse', isPrimary: true,
      });
      host.dispatchEvent(mk('pointerdown', c.plotW + 30, 150));
      host.dispatchEvent(mk('pointermove', c.plotW + 30, 210));
      host.dispatchEvent(mk('pointerup', c.plotW + 30, 210));
      host.setPointerCapture = orig;
      const manual = scale.auto === false;
      c.resetView();
      return { pass: manual && c.panes[0].scale.auto === true, info: `manual=${manual}` };
    });
    await test('交互/滚轮缩放不抛错', () => {
      const host = c.host;
      const r = host.getBoundingClientRect();
      const s0 = c.timeScale.barSpacing;
      host.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, clientX: r.left + 300, clientY: r.top + 200, bubbles: true, cancelable: true,
      }));
      const s1 = c.timeScale.barSpacing;
      c.timeScale.barSpacing = s0;
      return { pass: s1 !== s0, info: `${s0} → ${s1}` };
    });

    await test('交互/横向滑动平移时间轴（妙控鼠标左右滑，不缩放）', () => {
      const host = c.host;
      const r = host.getBoundingClientRect();
      c.timeScale.scrollToRealtime();
      c.timeScale.count = c.viewCount;
      const from0 = c.timeScale.visibleRange().from;
      const sp0 = c.timeScale.barSpacing;
      host.dispatchEvent(new WheelEvent('wheel', {
        deltaX: -320, deltaY: 0, clientX: r.left + 300, clientY: r.top + 200, bubbles: true, cancelable: true,
      }));
      const from1 = c.timeScale.visibleRange().from;
      const sp1 = c.timeScale.barSpacing;
      // 往右滑（deltaX<0）= 看更早的数据；且不该改变缩放比例
      return {
        pass: from1 < from0 && sp1 === sp0,
        info: `左端 ${from0} → ${from1}（更早），barSpacing ${sp0} → ${sp1}`,
      };
    });
    await test('交互/十字光标竖线吸附到最近 K 线中心（TradingView 口径）', () => {
      const host = c.host;
      const r = host.getBoundingClientRect();
      host.dispatchEvent(new PointerEvent('pointermove', {
        clientX: r.left + 300, clientY: r.top + 180, bubbles: true, pointerId: 3, pointerType: 'mouse',
      }));
      // TradingView coordinateToIndex(x, true)：整数索引，竖线画在 indexToCoordinate(index)；
      // hover.x 保留鼠标原始坐标供图例/按钮命中检测使用
      const want = Math.round(c.timeScale.indexAt(300));
      const ok = c.hover && Number.isInteger(c.hover.index)
        && c.hover.index === want
        && Math.abs(c.hover.crossX - c.timeScale.x(want)) < 0.01
        && Math.abs(c.hover.x - 300) < 0.01;
      return {
        pass: ok,
        info: c.hover
          ? `idx=${c.hover.index} · 竖线 x=${c.hover.crossX.toFixed(1)} · 鼠标 x=${c.hover.x.toFixed(1)}`
          : 'no hover',
      };
    });
    // 平移（触控板左右滑）后，同一个像素对应的 K 线换了 —— 竖线与底部日期标签必须跟着变。
    // 曾经的 bug：图滑走了、日期标签还停在滑动前那根。
    await test('交互/平移后光标索引跟随（触控板左右滑）', async () => {
      const host = c.host;
      const r = host.getBoundingClientRect();
      const px = 300;
      const before = c.hover && c.hover.index;
      host.dispatchEvent(new WheelEvent('wheel', {
        clientX: r.left + px, clientY: r.top + 180,
        deltaX: 240, deltaY: 0, deltaMode: 0, bubbles: true, cancelable: true,
      }));
      await new Promise((res) => setTimeout(res, 40));
      const want = Math.round(c.timeScale.indexAt(px));
      const ok = c.hover && c.hover.index === want && c.hover.index !== before
        && Math.abs(c.hover.crossX - c.timeScale.x(want)) < 0.01;
      // 滑回去，别把视口留给后面的用例
      host.dispatchEvent(new WheelEvent('wheel', {
        clientX: r.left + px, clientY: r.top + 180,
        deltaX: -240, deltaY: 0, deltaMode: 0, bubbles: true, cancelable: true,
      }));
      return {
        pass: ok,
        info: `index ${before} → ${c.hover && c.hover.index}（期望 ${want}）· crossX ${c.hover ? c.hover.crossX.toFixed(1) : '-'}`,
      };
    });

    /* -------------------------------------------------------------- 画线 */
    await test('画线/两次点击生成趋势线', async () => {
      const host = c.host;
      const orig = host.setPointerCapture;
      host.setPointerCapture = () => {};
      const r = host.getBoundingClientRect();
      const n0 = c.drawings.items.length;
      c.setTool('trend');
      const mk = (type, x, y) => new PointerEvent(type, {
        clientX: r.left + x, clientY: r.top + y, bubbles: true, cancelable: true, pointerId: 4, pointerType: 'mouse', isPrimary: true,
      });
      host.dispatchEvent(mk('pointerdown', 200, 200));
      host.dispatchEvent(mk('pointerup', 200, 200));
      host.dispatchEvent(mk('pointerdown', 400, 300));
      host.dispatchEvent(mk('pointerup', 400, 300));
      host.setPointerCapture = orig;
      return { pass: c.drawings.items.length === n0 + 1 && c.tool === null, info: `${n0} → ${c.drawings.items.length}, tool=${c.tool}` };
    });
    await test('画线/命中测试与删除', () => {
      const d = c.drawings.items[c.drawings.items.length - 1];
      const { t2x, p2y } = c.ctxHelpers();
      const mid = {
        x: (t2x(d.pts[0].t) + t2x(d.pts[1].t)) / 2,
        y: (p2y(d.pts[0].p) + p2y(d.pts[1].p)) / 2,
      };
      const hit = c.drawings.hitTest(mid.x, mid.y);
      c.drawings.selected = hit ? hit.id : null;
      const n0 = c.drawings.items.length;
      c.drawings.removeSelected();
      return { pass: !!hit && c.drawings.items.length === n0 - 1, info: hit ? `hit=${hit.id}` : '未命中' };
    });
    await test('画线/水平线容差命中', () => {
      const d = c.drawings.add('hline', [{ t: c.bars[Math.floor(c.viewCount * 0.5)].t, p: c.bars[Math.floor(c.viewCount * 0.5)].c }], '#ff6d00');
      const y = c.panes[0].scale.v2y(d.pts[0].p);
      const hit = c.drawings.hitTest(c.plotW * 0.5, y + 3);
      c.drawings.selected = null;
      c.drawings.items = c.drawings.items.filter((x) => x.id !== d.id);
      return { pass: !!hit && hit.id === d.id };
    });
    await test('画线/prepend 历史后锚点不错位', () => {
      const d = c.drawings.add('trend', [
        { t: c.bars[10].t, p: c.bars[10].c },
        { t: c.bars[20].t, p: c.bars[20].c },
      ], '#26a69a');
      const x0 = c.ctxHelpers().t2x(d.pts[0].t);
      const step = c.bars[1].t - c.bars[0].t;
      const fake = [];
      for (let i = 30; i >= 1; i -= 1) fake.push({ t: c.bars[0].t - step * i, o: 1, h: 1.1, l: 0.9, c: 1, v: 10 });
      c.prepend(fake);
      const x1 = c.ctxHelpers().t2x(d.pts[0].t);
      c.drawings.items = c.drawings.items.filter((x) => x.id !== d.id);
      return { pass: Math.abs(x0 - x1) < 0.6, info: `x ${x0.toFixed(1)} → ${x1.toFixed(1)}` };
    });
    await test('画线/持久化写入 localStorage', () => {
      const key = `tl.dw.${c.symbol}.${c.interval}`;
      const raw = localStorage.getItem(key);
      return { pass: raw !== null, info: key };
    });

    await test('画线/斐波那契·测量尺单点预览不报错', () => {
      const dl = c.drawings;
      let err = null;
      try {
        const p = { t: c.bars[10].t, p: c.bars[10].c };
        dl.render(c.baseCtx, c.theme, { type: 'fib', pts: [p], cursor: { x: 200, y: 150 } });
        dl.render(c.baseCtx, c.theme, { type: 'measure', pts: [p], cursor: { x: 260, y: 180 } });
      } catch (e) { err = e.message; }
      return { pass: !err, info: err || 'fib/measure 预览 OK' };
    });

    /* -------------------------------------------------------------- 回放 */
    await test('回放/进入后不泄露未来K线', () => {
      c.startReplay(0.5);
      const ok = c.viewCount === c.replay.index && c.replay.active;
      const before = c.bars.length;
      c.updateBar({ t: c.bars[c.bars.length - 1].t + 3600, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 });
      const notAppended = c.bars.length === before;
      c.stopReplay();
      return { pass: ok && notAppended, info: `viewCount=${ok}, 屏蔽实时=${notAppended}` };
    });
    await test('回放/单步前进与边界钳制', () => {
      c.startReplay(0.5);
      const i0 = c.replay.index;
      c.replayStep(1);
      const i1 = c.replay.index;
      c.replayStep(-9999);
      const i2 = c.replay.index;
      c.stopReplay();
      return { pass: i1 === i0 + 1 && i2 >= 10, info: `${i0}→${i1}, clamp=${i2}` };
    });

    /* ---------------------------------------------------------- 指标面板 */
    await test('面板/增删指标联动 pane 数量', () => {
      const n0 = c.panes.length;
      const inst = c.addIndicator('RSI');
      const n1 = c.panes.length;
      c.toggleIndicator(inst.key);
      const n2 = c.panes.length;
      c.toggleIndicator(inst.key);
      c.removeIndicator(inst.key);
      const n3 = c.panes.length;
      return { pass: n1 === n0 + 1 && n2 === n0 && n3 === n0, info: `${n0}→${n1}→${n2}→${n3}` };
    });
    await test('面板/改参数重算不报错', () => {
      const inst = c.addIndicator('MA', { length: 60 });
      const v0 = c.compiled.find((x) => x.key === inst.key).series[0].values.filter((x) => x !== null).length;
      c.setIndicatorParams(inst.key, { length: 10 });
      const v1 = c.compiled.find((x) => x.key === inst.key).series[0].values.filter((x) => x !== null).length;
      c.removeIndicator(inst.key);
      return { pass: v1 > v0, info: `${v0} → ${v1}` };
    });

    await test('指标/VRVP 可视区间量分布（价格柱 + 参数夹紧）', () => {
      const before = c.panes.length;
      const inst = c.addIndicator('VRVP', { rows: 120, width: 70, delta: 0 });
      const afterPanes = c.panes.length; // 主图指标，不新增副图
      const comp = c.compiled.find((x) => x.type === 'VRVP');
      const prof = comp && comp.series.find((s) => s.type === 'profile');
      // 越界夹紧：rows 99999 → 250，width 1 → 30
      c.setIndicatorParams(inst.key, { rows: 99999, width: 1 });
      const pc = c.compiled.find((x) => x.key === inst.key).series[0].params;
      // 对齐参数（align）两种画法都要守门：
      //   靠左 → 卖段左端一律 x≈0；居中 → 买段一律从轴线 widthPx/2 起步（左右镜像）
      const ctx0 = c.baseCtx;
      const origRect = ctx0.fillRect.bind(ctx0);
      const geo = (params) => {
        const hits = [];
        ctx0.fillRect = (x, y, w, h) => {
          const st = String(ctx0.fillStyle).replace(/\s+/g, '');
          if (st === 'rgba(20,157,255,0.55)' || st === 'rgba(159,241,89,0.55)') hits.push({ st, x });
          return origRect(x, y, w, h);
        };
        c.setIndicatorParams(inst.key, params);
        c.render();
        ctx0.fillRect = origRect;
        return {
          sell: hits.filter((r) => r.st.indexOf('20,157') >= 0).map((r) => r.x),
          buy: hits.filter((r) => r.st.indexOf('159,241') >= 0).map((r) => r.x),
        };
      };
      const left = geo({ rows: 120, width: 70, delta: 1, htf: 0, align: 0 });
      const leftOk = left.sell.length > 0 && left.sell.every((x) => x < 1.5);
      const center = geo({ rows: 120, width: 70, delta: 1, htf: 0, align: 1 });
      const axis = (c.plotW * 0.7) / 2;
      const centerOk = center.buy.length > 0 && center.buy.every((x) => Math.abs(x - axis) < 1.5);
      // delta + HTF 组合也要能画（不抛错）
      c.setIndicatorParams(inst.key, { delta: 1, htf: 1, htfTf: 5, htfIso: 0 });
      c.render();
      c.removeIndicator(inst.key);
      return {
        pass: afterPanes === before && !!prof && pc.rows === 250 && pc.width === 30 && leftOk && centerOk,
        info: `pane ${before}→${afterPanes}，rows=${pc.rows}，width=${pc.width}，profile=${!!prof}，靠左=${leftOk}，居中=${centerOk}（轴 ${Math.round(axis)}）`,
      };
    });

    await test('指标/CHN-RMA 九线均线组', () => {
      const inst = c.addIndicator('CHNRMA');
      const comp = c.compiled.find((x) => x.key === inst.key);
      const lines = comp ? comp.series.filter((s) => s.type === 'line').length : 0;
      const last = comp ? comp.series[0].values[c.bars.length - 1] : null;
      c.removeIndicator(inst.key);
      return { pass: lines === 9 && Number.isFinite(last), info: `${lines} 条 RMA，末值 ${Number.isFinite(last) ? last.toFixed(2) : '--'}` };
    });

    await test('指标/TWO 双均线抵扣价体系（竖线可调透明）', () => {
      const inst = c.addIndicator('TWO', {
        moveLabel: 0, useSma: 1, useEma: 1, colorBars: 1, yellowDot: 1, vlineAlpha: 40, verticalRef: 1, showPrice: 1,
      });
      const comp = c.compiled.find((x) => x.key === inst.key);
      const types = comp ? comp.series.map((s) => s.type) : [];
      const lines = types.filter((t) => t === 'line').length; // SMA×3(实) + EMA×3(虚)
      const pts = types.filter((t) => t === 'points').length; // 只剩「平移指示」点
      const vln = comp ? comp.series.find((s) => s.type === 'vline') : null;
      const vlineN = vln ? (vln.lines || []).length : 0;
      const a0 = vln ? vln.alpha : null;
      c.setIndicatorParams(inst.key, { vlineAlpha: 80 });
      const comp2 = c.compiled.find((x) => x.key === inst.key);
      const vln2 = comp2 ? comp2.series.find((s) => s.type === 'vline') : null;
      const a1 = vln2 ? vln2.alpha : null;
      const ema20 = comp ? comp.series.find((s) => s.label === 'EMA20') : null;
      const last = ema20 ? ema20.values[c.bars.length - 1] : null;
      c.removeIndicator(inst.key);
      return {
        pass: lines === 6 && types.includes('barcolor') && pts === 1 && vlineN === 3
          && Math.abs(a0 - 0.4) < 1e-9 && Math.abs(a1 - 0.8) < 1e-9 && types.includes('labels') && Number.isFinite(last),
        info: `线 ${lines}，points ${pts}，竖线 ${vlineN}，alpha ${a0}→${a1}`,
      };
    });

    await test('指标/TWO 缺口探测与推演底色', async () => {
      const m = await import('./js/indicators.js');
      // 造 40 根：前 30 根窄幅震荡，第 30 根整体跳上 200 且之后持续走高（跳空永不回补）
      const bars = [];
      for (let i = 0; i < 40; i += 1) {
        const base = i < 30 ? 100 + (i % 2) * 0.5 : 200 + (i - 30);
        const o = base;
        const cl = base + (i % 2 ? -0.4 : 0.4);
        bars.push({ t: 1e6 + i * 86400, o, h: Math.max(o, cl) + 0.3, l: Math.min(o, cl) - 0.3, c: cl, v: 100 });
      }
      const base = { colorBars: 0, useSma: 0, useEma: 0, yellowDot: 0, verticalRef: 0, showPrice: 0 };
      const mk = (p) => m.compileIndicator(bars, { type: 'TWO', key: 'k', params: { ...base, ...p }, colors: [] });
      const on = mk({ showGaps: 1, showTbg: 1, moveTime: 10 });
      const off = mk({ showGaps: 0, showTbg: 0 });
      const gp = on.series.find((s) => s.type === 'gaps');
      const vb = on.series.find((s) => s.type === 'vbands');
      const segs = gp ? gp.segs : [];
      const ordered = segs.every((g) => g.t1 <= g.t2);
      const typesOff = off.series.map((s) => s.type);
      return {
        pass: segs.length >= 2 && segs.length % 2 === 0 && ordered && !!vb && vb.bands.length >= 3
          && !typesOff.includes('gaps') && !typesOff.includes('vbands'),
        info: `缺口段 ${segs.length}（${segs.length / 2} 个跳空），色带 ${vb ? vb.bands.length : 0}，关闭时 [${typesOff.join(',') || '空'}]`,
      };
    });

    await test('面板/重复添加不叠加，且每条都有删除按钮', async () => {
      const n0 = c.indicators.length;
      c.addIndicator('VWAP');
      const n1 = c.indicators.length; // +1
      c.addIndicator('VWAP');
      const n2 = c.indicators.length; // 去重，仍是 +1
      c.addIndicator('MA', { length: 20 });
      c.addIndicator('MA', { length: 60 });
      const maCount = c.indicators.filter((i) => i.type === 'MA').length; // 不同参数可并存
      document.querySelector('#btnIndicators').click();
      await wait(120);
      const delCount = document.querySelectorAll('#indicatorPopover button[title="删除"]').length;
      for (const k of c.indicators.map((i) => i.key)) c.removeIndicator(k);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return {
        pass: n1 === n0 + 1 && n2 === n0 + 1 && maCount === 2 && delCount === n2 - n0 + maCount,
        info: `数量 ${n0}→${n1}→${n2}，MA 并存 ${maCount}，删除按钮 ${delCount}`,
      };
    });

    await test('面板/副图高度可调（mainRatio）', () => {
      const vol = c.addIndicator('RSI');
      const h1 = c.panes.find((p) => p.kind === 'sub').height;
      c.mainRatioCustom = true;
      c.mainRatio = 0.45;
      c._layout();
      const h2 = c.panes.find((p) => p.kind === 'sub').height;
      c.mainRatioCustom = false;
      c.mainRatio = 0.66;
      c.removeIndicator(vol.key);
      c._layout();
      return { pass: h2 > h1 + 10, info: `副图 ${h1.toFixed(0)} → ${h2.toFixed(0)} px` };
    });

    await test('面板/副图高度写入状态（重开可还原）', async () => {
      const vol = c.addIndicator('RSI');
      c.mainRatioCustom = true;
      c.mainRatio = 0.45;
      c._layout();
      c.emitChange();
      await wait(700); // persist 有 400ms 节流
      const raw = JSON.parse(localStorage.getItem('tl.state.v4') || '{}');
      const mkt = raw.market;
      const arr = (raw.slotsByMarket && raw.slotsByMarket[mkt]) || [];
      const slot = arr[tl.state.active];
      const saved = slot ? slot.mainRatio : null;
      // 清理：恢复默认比例并移除副图
      c.mainRatioCustom = false;
      c.mainRatio = 0.66;
      c._layout();
      c.removeIndicator(vol.key);
      c.emitChange();
      return {
        pass: typeof saved === 'number' && Math.abs(saved - 0.45) < 0.01,
        info: `写入 ${mkt}[${tl.state.active}].mainRatio=${saved}`,
      };
    });

    await test('自选/可添加自定义品种并去重', () => {
      const before = tl.state.watchlist.length;
      const ok1 = tl.addToWatchlist('ETCUSDT');
      const n1 = tl.state.watchlist.length;
      const ok2 = tl.addToWatchlist('ETCUSDT');
      const n2 = tl.state.watchlist.length;
      const i = tl.state.watchlist.indexOf('ETCUSDT');
      if (i >= 0) tl.state.watchlist.splice(i, 1);
      tl.syncWatchlist();
      return { pass: ok1 === true && n1 === before + 1 && ok2 === false && n2 === before + 1, info: `${before}→${n1}→${n2}` };
    });

    await test('面板/应用参数后图表不塌陷（pane 高度正常）', () => {
      const inst = c.addIndicator('MA', { length: 20 });
      const h0 = c.panes[0].height;
      c.setIndicatorParams(inst.key, { length: 50 });
      const h1 = c.panes[0].height;
      c.removeIndicator(inst.key);
      return { pass: h0 > 100 && h1 > 100, info: `主图高 ${h0.toFixed(0)}→${h1.toFixed(0)}` };
    });

    await test('面板/参数面板不超出窗口（应用按钮可点）', async () => {
      const inst = c.addIndicator('VRVP');
      await wait(60);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.querySelector('#btnIndicators').click();
      await wait(120);
      const gear = document.querySelector('#indicatorPopover button[title="参数"]');
      let rect = { top: 0, bottom: 0 };
      let hasApply = false;
      if (gear) {
        gear.click();
        await wait(120);
        const pop = document.querySelector('#paramsPopover');
        rect = pop.getBoundingClientRect();
        hasApply = !!pop.querySelector('.btn-primary');
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      c.removeIndicator(inst.key);
      const within = rect.bottom <= window.innerHeight + 1 && rect.top >= -1;
      return { pass: !!gear && hasApply && within, info: `bottom ${rect.bottom.toFixed(0)} / 视口 ${window.innerHeight}，apply=${hasApply}` };
    });

    await test('自选/可拖动排序', () => {
      const arr = tl.state.watchlist;
      const a0 = arr[0];
      const a1 = arr[1];
      tl.moveInWatchlist(0, 1);
      const ok = arr[1] === a0 && arr[0] === a1;
      tl.moveInWatchlist(1, 0);
      const restored = arr[0] === a0;
      const rowEl = document.querySelector('#watchlist .wl-row');
      return { pass: ok && restored && !!rowEl && rowEl.draggable === true, info: `${a0}⇄${a1}，draggable=${rowEl && rowEl.draggable}` };
    });

    /* ------------------------------------------------------ 主题 / 布局 */
    await test('主题/深色切换生效', () => {
      c.setTheme('dark');
      const bg = c.theme.bg;
      c.setTheme('light');
      return { pass: bg === '#131722', info: bg };
    });
    await test('配色/涨绿跌红可切换', () => {
      c.setUpDown('us');
      const up = c.colors.up;
      c.setUpDown('cn');
      return { pass: up === '#089981', info: up };
    });
    await test('布局/1→4→1 图表实例正确', async () => {
      tl.setLayout(4);
      await wait(300);
      const n4 = tl.charts.length;
      tl.setLayout(1);
      await wait(300);
      const n1 = tl.charts.length;
      return { pass: n4 === 4 && n1 === 1, info: `${n4} / ${n1}` };
    });
    await test('布局/切换后画布尺寸非零', async () => {
      const ch = tl.charts[0].chart;
      await wait(200);
      return { pass: ch.w > 200 && ch.h > 150, info: `${ch.w}×${ch.h}` };
    });

    await test('工具/画线栏默认收起，点箭头展开/收起', async () => {
      const rail = document.querySelector('#toolrail');
      const collapsed0 = rail.classList.contains('collapsed');
      const n0 = rail.children.length;
      rail.querySelector('.rail-toggle').click();
      await wait(90);
      const open = !rail.classList.contains('collapsed') && rail.children.length > n0;
      rail.querySelector('.rail-toggle').click();
      await wait(90);
      const closed = rail.classList.contains('collapsed') && rail.children.length === n0;
      return { pass: collapsed0 && n0 === 1 && open && closed, info: `收起(${n0}) → 展开 → 收起` };
    });

    /* ------------------------------------------------------------ 性能 */
    await test('性能/单帧渲染耗时', () => {
      const t0 = performance.now();
      for (let i = 0; i < 20; i += 1) c.render();
      const ms = (performance.now() - t0) / 20;
      return { pass: ms < 40, info: `${ms.toFixed(2)} ms/帧` };
    });
    await test('性能/指标重算耗时', () => {
      c.addIndicator('MACD');
      const t0 = performance.now();
      for (let i = 0; i < 10; i += 1) c.rebuildIndicators();
      const ms = (performance.now() - t0) / 10;
      const last = c.indicators[c.indicators.length - 1];
      c.removeIndicator(last.key);
      return { pass: ms < 30, info: `${ms.toFixed(2)} ms/次` };
    });

    /* -------------------------------------------------------- 数据源切换 */
    await test('数据源/Gate 可加载', async () => {
      const { Feed } = await import('app://tradelens/js/feed.js');
      const f = new Feed({ symbol: 'BTCUSDT', interval: '1h', provider: 'gate' });
      const bars = await f.load(200);
      const ok = bars.length > 50 && bars.every((b) => b.h >= b.l);
      return { pass: ok, info: `${bars.length} 根` };
    });

    /* ------------------------------------------------------------ 清理 */
    c.setTool(null);
    c.drawings.clear();
    c.resetView();

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass), all: R };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5), partial: R };
  }
})();
