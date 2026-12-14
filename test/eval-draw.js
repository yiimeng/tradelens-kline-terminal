/* 画线量度标签的目视自检：布几个典型图形，配合 TL_SHOT 出图人工看
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE TL_EVAL=test/eval-draw.js TL_SHOT=/tmp/draw.png \
 *     "$HOME/.tl-deps/dist/Electron.app/Contents/MacOS/Electron" --no-sandbox \
 *     --disable-gpu --user-data-dir=/tmp/tl-draw .
 */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const c = tl.charts[0].chart;

    for (let i = 0; i < 120 && c.bars.length < 300; i += 1) await wait(200);
    if (c.bars.length < 300) throw new Error(`行情未就绪，bars=${c.bars.length}`);

    c.drawings.clear();
    const H = c.panes[0].height;
    // 按「屏幕比例」下笔，落点吸附交给 snapT（和真实点击同一条路径）
    const at = (fx, fy) => ({
      t: c.snapT(c.i2t(c.timeScale.indexAt(c.plotW * fx))),
      p: c.panes[0].scale.y2v(H * fy),
    });

    // 高 → 低（跌幅），两锚点都在屏内：标签居中在框里
    c.drawings.add('rect', [at(0.05, 0.16), at(0.30, 0.52)], '#2962ff');
    // 低 → 高（涨幅）
    c.drawings.add('rect', [at(0.35, 0.60), at(0.50, 0.38)], '#ff6d00');
    // 很小的框：标签要自动落到框外，不能压住 K 线
    c.drawings.add('rect', [at(0.62, 0.18), at(0.655, 0.24)], '#7e57c2');
    // 趋势线（选中态才标量度，下面会把它设为选中）
    const tr = c.drawings.add('trend', [at(0.08, 0.78), at(0.44, 0.70)], '#ab47bc');
    // 斐波那契：档位标签 + 顶部总幅度
    c.drawings.add('fib', [at(0.52, 0.28), at(0.70, 0.62)], '#26a69a');
    // 测量尺
    c.drawings.add('measure', [at(0.72, 0.86), at(0.93, 0.74)], '#f23645');

    // 正在拖的矩形：预览也要带量度（虚线框）
    c.tool = 'rect';
    c._placeToolPoint(c.plotW * 0.55, H * 0.72);
    // 真实鼠标滑动：光标与预览边都要落在 bar 中心
    const r = c.host.getBoundingClientRect();
    const hx0 = c.plotW * 0.782 + 1.7;   // 故意落在两根之间
    c.host.dispatchEvent(new PointerEvent('pointermove', {
      clientX: r.left + hx0, clientY: r.top + H * 0.9,
      bubbles: true, pointerId: 9, pointerType: 'mouse', isPrimary: true,
    }));
    const hoverSnapped = Number.isInteger(c.hover.index)
      && Math.abs(c.hover.x - c.timeScale.x(c.hover.index)) < 1e-6;

    c.drawings.selected = tr.id;
    c.render();
    c.renderOverlay();
    await wait(600);
    return {
      bars: c.bars.length,
      items: c.drawings.items.length,
      hoverSnapped,
      anchorsOnBar: c.drawings.items.every((d) => d.pts.every((p) => {
        const i = c.t2i(p.t);
        return Math.abs(i - Math.round(i)) < 1e-9;
      })),
    };
  } catch (e) {
    return { error: e.message, stack: String(e.stack || '').split('\n').slice(0, 4) };
  }
})();
