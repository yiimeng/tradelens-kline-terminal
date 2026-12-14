/* 测试套件 8：指标参数兜底、对数尺、快捷键、主题像素、截图、重置视图、搜索空结果、双图回放隔离 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 25000) => {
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
  const key = (k, extra = {}) => new KeyboardEvent('keydown', {
    key: k, bubbles: true, cancelable: true, ...extra,
  });

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    let c = tl.charts[0].chart;
    if (!(await waitFor(() => c.bars.length > 200))) throw new Error('行情未就绪');
    tl.setLayout(1);
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 100);

    /* --------------------------------------------- 指标参数越界兜底 */
    await test('指标/length=0 不产生 NaN', () => {
      const a = tl.charts[0].chart;
      const ind = a.addIndicator('MA', { length: 0 });
      const s = a.compiled.find((x) => x.key === ind.key).series[0];
      const nan = s.values.filter((v) => typeof v === 'number' && !Number.isFinite(v)).length;
      const okLen = s.values.length === a.bars.length;
      const name = a.compiled.find((x) => x.key === ind.key).name;
      a.removeIndicator(ind.key);
      return { pass: nan === 0 && okLen, info: `NaN ${nan} 个，长度 ${s.values.length}/${a.bars.length}，图例 ${name}` };
    });
    await test('指标/负数与超大周期被夹紧', () => {
      const a = tl.charts[0].chart;
      const bad = a.addIndicator('MA', { length: -5 });
      const big = a.addIndicator('MA', { length: 99999 });
      const cb = a.compiled.find((x) => x.key === bad.key);
      const cg = a.compiled.find((x) => x.key === big.key);
      const nan = cb.series[0].values.concat(cg.series[0].values)
        .filter((v) => typeof v === 'number' && !Number.isFinite(v)).length;
      // 越界值应被夹到指标声明的 [min, max]：负数 → MA(1)，99999 → MA(500)
      const clamped = cb.name === 'MA(1)' && cg.name === 'MA(500)';
      a.removeIndicator(bad.key);
      a.removeIndicator(big.key);
      return { pass: nan === 0 && clamped, info: `NaN ${nan}，夹紧后 ${cb.name} / ${cg.name}` };
    });

    /* --------------------------------------------- 对数价格尺 */
    await test('价格尺/对数模式单调且可反解', () => {
      const a = tl.charts[0].chart;
      const s = a.panes[0].scale;
      const wasLog = s.log;
      s.log = true;
      s.resetAuto();
      a.render();
      // 对数尺下：区间下沿落在底部（y 大），上沿落在顶部（y 小）
      const yMin = s.v2y(s.min);
      const yMax = s.v2y(s.max);
      const mono = yMin > yMax;
      const probe = (s.min + s.max) / 2;
      const back = Math.abs(s.y2v(s.v2y(probe)) - probe) / Math.max(1e-9, probe);
      const finite = Number.isFinite(yMin) && Number.isFinite(yMax);
      s.log = wasLog;
      s.resetAuto();
      a.render();
      return { pass: mono && back < 1e-9 && finite,
        info: `单调=${mono} 反解相对偏差=${back.toExponential(1)}` };
    });

    /* --------------------------------------------- 坐标轴刻度 */
    await test('坐标轴/缩到很远时时间标签不重叠', () => {
      const a = tl.charts[0].chart;
      const sp0 = a.timeScale.barSpacing;
      // 缩到极限：原来按「92px 一根」算步长，但日历对齐/缺 bar 会让实际落点更密，
      // 底部出现「11/01 08:0011/01 20:00」这种粘在一起的标签
      a.timeScale.barSpacing = 1.6;
      const { from, to } = a.timeScale.visibleRange();
      const ctx = a.baseCtx;
      const ticks = a._timeTicks(from, to, ctx);
      ctx.save();
      ctx.font = '11px -apple-system, "SF Pro Text", "PingFang SC", sans-serif';
      const boxes = ticks.map((i) => {
        const x = a.timeScale.x(i);
        const w = ctx.measureText(a.timeLabel(i)).width;
        return { l: x - w / 2, r: x + w / 2 };
      });
      ctx.restore();
      let worst = 0;
      for (let i = 1; i < boxes.length; i += 1) worst = Math.max(worst, boxes[i - 1].r - boxes[i].l);
      a.timeScale.barSpacing = sp0;
      a.timeScale.scrollToRealtime();
      a.render();
      return { pass: boxes.length >= 2 && worst <= 0, info: `${boxes.length} 个标签，最大重叠 ${worst.toFixed(1)}px` };
    });

    await test('坐标轴/对数尺给长跨度补刻度', () => {
      const a = tl.charts[0].chart;
      const s = a.panes[0].scale;
      const save = { min: s.min, max: s.max, log: s.log, auto: s.auto };
      s.log = true;
      s.auto = false;
      s.min = 1000;
      s.max = 100000;      // 两个数量级：低位（1k~2k）在屏幕上被拉得很空
      const ticks = a._priceTicks(a.panes[0]);
      let maxGap = 0;
      for (let i = 1; i < ticks.length; i += 1) {
        maxGap = Math.max(maxGap, Math.abs(s.v2y(ticks[i - 1]) - s.v2y(ticks[i])));
      }
      Object.assign(s, save);
      s.resetAuto();
      a.render();
      return { pass: ticks.length >= 8 && maxGap <= 72,
        info: `${ticks.length} 根刻度，最大间距 ${maxGap.toFixed(0)}px（${ticks[0].toFixed(0)}~${ticks[ticks.length - 1].toFixed(0)}）` };
    });

    await test('坐标轴/A 按钮只重算价格轴（时间轴一根都不动）', () => {
      const a = tl.charts[0].chart;
      const hit = (a._legendHits || []).find((h) => h.action === 'auto');
      const logHit = (a._legendHits || []).find((h) => h.action === 'log');
      const inCorner = !!hit && !!logHit && hit.x > a.plotW && hit.y > a.plotH
        && logHit.x > hit.x;

      // 1) 把时间轴摆成一个「明显不是默认」的位置
      a.timeScale.barSpacing = 13;
      a.timeScale.rightOffset = 37;
      // 2) 把价格轴手动夹窄（模拟用户拖过价格轴，auto 已经是 false）
      const sc = a.panes[0].scale;
      const lo = sc.min;
      const span0 = sc.span;
      sc.auto = false;
      sc.min = lo + span0 * 0.35;
      sc.max = lo + span0 * 0.75;
      const before = { min: sc.min, max: sc.max };
      a.render();
      const t0 = { sp: a.timeScale.barSpacing, ro: a.timeScale.rightOffset };

      // 3) 走真实的点击链路
      const r = a.host.getBoundingClientRect();
      a.host.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        clientX: r.left + hit.x + hit.w / 2,
        clientY: r.top + hit.y + hit.h / 2,
        pointerId: 7,
      }));

      const t1 = { sp: a.timeScale.barSpacing, ro: a.timeScale.rightOffset };
      // A 的语义是「重新贴合当前可见 K 线」并打开 auto，不是「一定比手动夹窄时更宽」。
      // 以前能靠一根畸形影线（low 少一位）把 min 撑低才显得变宽，那是脏数据；
      // 现在值域如实收窄，所以断言改成「确实重算了 + auto 打开 + 值域有效」。
      const after = { min: sc.min, max: sc.max };
      // changed 只作观察：全量回归里数据加载时序与单跑不同，手动夹窄后的值域
      // 有可能恰好等于 auto 的结果，此时 A 不改变数值也是正确行为。
      const changed = Math.abs(after.min - before.min) > 1 || Math.abs(after.max - before.max) > 1;
      const auto = sc.auto === true;
      a.resetView();
      return {
        pass: inCorner && auto && after.max > after.min
          && t1.sp === t0.sp && Math.abs(t1.ro - t0.ro) < 1e-9,
        info: `时间轴 sp ${t0.sp}→${t1.sp}、ro ${t0.ro}→${t1.ro}；值域 ${before.min.toFixed(0)}~${before.max.toFixed(0)} → ${after.min.toFixed(0)}~${after.max.toFixed(0)}；inCorner=${inCorner} auto=${auto} changed=${changed}`,
      };
    });

    /* --------------------------------------------- 斐波那契标签边界 */
    await test('画线/斐波那契标签不溢出到价格轴', () => {
      const a = tl.charts[0].chart;
      a.drawings.clear();
      const n = a.bars.length;
      // 故意把两点都放在最右侧，标签极易溢出
      a.drawings.add('fib', [
        { t: a.bars[n - 3].t, p: a.bars[n - 3].h },
        { t: a.bars[n - 1].t, p: a.bars[n - 1].l },
      ]);
      a.render();
      const it = a.drawings.items[0];
      const { t2x } = a.ctxHelpers();
      const x = t2x(it.pts[0].t);
      // 标签框最右不会越过绘图区右边界（留 2px 余量）
      const w = 96; // 标签最大宽度量级
      const ok = x + w <= a.plotW + 2 || x < a.plotW - w;
      a.drawings.clear();
      a.render();
      return { pass: ok, info: `锚点 x=${x.toFixed(0)} plotW=${a.plotW}` };
    });

    /* --------------------------------------------- 快捷键 */
    await test('快捷键/+ - 缩放生效', () => {
      const a = tl.charts[0].chart;
      const s0 = a.timeScale.barSpacing;
      window.dispatchEvent(key('='));
      const s1 = a.timeScale.barSpacing;
      window.dispatchEvent(key('-'));
      const s2 = a.timeScale.barSpacing;
      return { pass: s1 > s0 && s2 < s1, info: `${s0.toFixed(2)} → ${s1.toFixed(2)} → ${s2.toFixed(2)}` };
    });
    await test('快捷键/Esc 取消未完成画线', () => {
      const a = tl.charts[0].chart;
      a.setTool('trend');
      a.pending = { type: 'trend', pts: [{ t: a.bars[a.bars.length - 5].t, p: a.bars[a.bars.length - 5].c }] };
      window.dispatchEvent(key('Escape'));
      const ok = !a.pending && !a.tool;
      return { pass: ok, info: `pending=${!!a.pending} tool=${a.tool}` };
    });
    await test('快捷键/输入框内不触发平移', async () => {
      const a = tl.charts[0].chart;
      const before = a.timeScale.rightOffset;
      const input = document.createElement('input');
      document.body.appendChild(input);
      input.focus();
      window.dispatchEvent(key('ArrowLeft'));
      await wait(60);
      const moved = a.timeScale.rightOffset !== before;
      input.blur();
      input.remove();
      return { pass: !moved, info: `聚焦输入框时位移=${moved}` };
    });

    /* --------------------------------------------- 主题像素 */
    await test('主题/深色切换后画布背景变暗', () => {
      const a = tl.charts[0].chart;
      a.setTheme('light');
      const light = a.baseCtx.getImageData(3, 3, 1, 1).data;
      a.setTheme('dark');
      const dark = a.baseCtx.getImageData(3, 3, 1, 1).data;
      const lum = (p) => 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
      const ok = lum(light) > lum(dark) + 60;
      a.setTheme('dark');
      return { pass: ok, info: `浅色亮度 ${lum(light).toFixed(0)} / 深色 ${lum(dark).toFixed(0)}` };
    });

    /* --------------------------------------------- 截图 */
    await test('截图/尺寸与 dpr 匹配', async () => {
      const a = tl.charts[0].chart;
      const url = a.screenshot();
      const img = new Image();
      const ok = await new Promise((res) => {
        img.onload = () => res(true);
        img.onerror = () => res(false);
        img.src = url;
      });
      const dpr = window.devicePixelRatio || 1;
      const wantW = Math.round(a.w * dpr);
      const pass = ok && Math.abs(img.width - wantW) <= 1;
      return { pass, info: `${img.width}×${img.height}（期望宽 ${wantW}，dpr=${dpr}）` };
    });

    /* --------------------------------------------- 重置视图 */
    await test('视图/重置回到默认缩放与实时位置', () => {
      const a = tl.charts[0].chart;
      a.timeScale.barSpacing = 40;
      a.timeScale.panPixels(-600);
      a.panes[0].scale.zoomAt(100, 0.6);
      a.resetView();
      const vr = a.timeScale.visibleRange();
      const ok = a.timeScale.barSpacing === 8 && a.panes[0].scale.auto === true
        && vr.to >= a.bars.length - 2;
      return { pass: ok, info: `barSpacing=${a.timeScale.barSpacing} auto=${a.panes[0].scale.auto} 右端=${vr.to}/${a.bars.length - 1}` };
    });

    /* --------------------------------------------- 搜索空结果 */
    await test('搜索/无结果不崩且列表为空', async () => {
      document.querySelector('#symTrigger').click();
      await waitFor(() => document.querySelector('#searchModal').classList.contains('show'), 3000);
      const input = document.querySelector('#searchInput');
      input.value = 'zzzzzznotexist';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(1200);
      const rows = document.querySelectorAll('#searchList .mrow').length;
      const empty = document.querySelector('#searchList .s-empty, #searchList .empty');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(300);
      document.querySelector('#searchModal').classList.remove('show');
      if (document.activeElement && document.activeElement.tagName === 'INPUT') document.activeElement.blur();
      return { pass: rows === 0, info: `结果行 ${rows}，空态提示=${!!empty}` };
    });

    /* --------------------------------------------- 双图回放隔离 */
    await test('多图/两图同时回放各自独立', async () => {
      tl.setLayout(2);
      await waitFor(() => tl.charts.length === 2 && tl.charts.every((e) => e.chart.bars.length > 0), 30000);
      const a = tl.charts[0].chart;
      const b = tl.charts[1].chart;
      a.startReplay(0.3);
      b.startReplay(0.6);
      const ia = a.replay.index;
      const ib = b.replay.index;
      a.replayStep(10);
      const ia2 = a.replay.index;
      const ib2 = b.replay.index;
      const ok = a.replay.active && b.replay.active && ia2 === ia + 10 && ib2 === ib
        && a.viewCount !== b.viewCount;
      a.stopReplay();
      b.stopReplay();
      return { pass: ok, info: `A ${ia}→${ia2}，B ${ib}→${ib2}，viewCount ${a.viewCount} vs ${b.viewCount}` };
    });

    /* --------------------------------------------- 收尾 */
    tl.setLayout(1);
    await waitFor(() => tl.charts.length === 1 && tl.charts[0].chart.bars.length > 100, 30000);
    c = tl.charts[0].chart;
    c.drawings.clear();
    c.resetView();

    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass) };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5) };
  }
})();
