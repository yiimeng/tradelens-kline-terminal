/* 坐标轴自检：时间标签避让 / 对数尺补刻度 / A·L 角落开关
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE TL_EVAL=test/eval-axis.js TL_SHOT=/tmp/axis.png \
 *     "$HOME/.tl-deps/dist/Electron.app/Contents/MacOS/Electron" --no-sandbox \
 *     --disable-gpu --user-data-dir=/tmp/tl-axis .
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const c = tl.charts[0].chart;
    const ready = async (min = 100) => {
      for (let i = 0; i < 120 && c.bars.length < min; i += 1) await wait(200);
    };
    await ready(300);
    if (c.bars.length < 300) throw new Error(`行情未就绪，bars=${c.bars.length}`);

    const FONT11 = '11px -apple-system, "SF Pro Text", "PingFang SC", sans-serif';
    const widths = (list, ctx) => list.map((i) => {
      const x = c.timeScale.x(i);
      const w = ctx.measureText(c.timeLabel(i)).width;
      return { l: x - w / 2, r: x + w / 2 };
    });
    const worst = (list, ctx) => {
      const b = widths(list, ctx);
      let w = 0;
      for (let k = 1; k < b.length; k += 1) w = Math.max(w, b[k - 1].r - b[k].l);
      return +w.toFixed(1);
    };
    // 未做避让的候选集（= 修改前 _timeTicks 的输出）
    const rawTicks = (from, to, sp, secPerBar) => {
      const step = Math.max(1, Math.round(92 / sp));
      const stepSec = step * (secPerBar || c.intervalSeconds());
      const al = [];
      for (let i = from; i <= to; i += 1) {
        const b = c.bars[i];
        if (b && b.t % stepSec === 0) al.push(i);
      }
      if (al.length >= 2) return al;
      const out = [];
      const off = from % step;
      for (let i = from + (step - off) % step; i <= to; i += step) out.push(i);
      return out;
    };

    const diag = [];
    const sp0 = c.timeScale.barSpacing;
    for (const interval of ['1d', '1w', '1M']) {
      tl.applyInterval(interval);
      for (let i = 0; i < 80 && c.interval !== interval; i += 1) await wait(150);
      await wait(500);
      await ready(80);
      for (const sp of [1.6, 3, 8]) {
        c.timeScale.barSpacing = sp;
        const { from, to } = c.timeScale.visibleRange();
        const ctx = c.baseCtx;
        ctx.save();
        ctx.font = FONT11;
        // 改之前的 intervalSeconds（1w/1M 漏写 -> 默认 3600）
        const oldSec = { '1w': 3600, '1M': 3600 }[interval] || c.intervalSeconds();
        const oldTicks = rawTicks(from, to, sp, oldSec);
        const raw = rawTicks(from, to, sp);
        const thin = c._timeTicks(from, to, ctx);
        diag.push({
          interval, sp,
          oldPx: worst(oldTicks, ctx), oldN: oldTicks.length,
          rawPx: worst(raw, ctx), rawN: raw.length,
          thinN: thin.length, thinPx: worst(thin, ctx),
        });
        ctx.restore();
      }
    }
    c.timeScale.barSpacing = sp0;

    // 回到日线：自动铺满 + 对数，跨度大，正好检验补刻度
    tl.applyInterval('1d');
    for (let i = 0; i < 80 && c.interval !== '1d'; i += 1) await wait(150);
    await wait(600);
    await ready(200);
    c.fitPriceAuto();
    c.setLogScale(true);
    await wait(300);

    const pane = c.panes[0];
    const ticks = c._priceTicks(pane);
    let maxGap = 0;
    for (let i = 1; i < ticks.length; i += 1) {
      maxGap = Math.max(maxGap, Math.abs(pane.scale.v2y(ticks[i - 1]) - pane.scale.v2y(ticks[i])));
    }
    const hits = c._legendHits || [];
    c.hover = { x: c.plotW + 40, y: c.plotH + 12, index: c.viewCount - 1 };
    c.render();
    c.renderOverlay();
    await wait(500);
    return {
      interval: c.interval,
      bars: c.bars.length,
      sp: +c.timeScale.barSpacing.toFixed(2),
      log: c.mainScale.log,
      priceRange: `${pane.scale.min.toFixed(0)}~${pane.scale.max.toFixed(0)}`,
      priceTicks: ticks.length,
      maxTickGap: +maxGap.toFixed(0),
      tickSample: ticks.slice(0, 8).map((v) => Math.round(v)),
      toggleHits: hits.filter((h) => h.action === 'auto' || h.action === 'log')
        .map((h) => `${h.action}@${Math.round(h.x)},${Math.round(h.y)}`),
      diag,
    };
  } catch (e) {
    return { error: e.message, stack: String(e.stack || '').split('\n').slice(0, 4) };
  }
})();
