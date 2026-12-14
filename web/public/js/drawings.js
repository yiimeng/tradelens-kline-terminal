/* 画线层：趋势线 / 射线 / 水平线 / 矩形 / 斐波那契 / 测量尺
 *
 * 锚点用「时间 + 价格」存储（而非索引），这样增量加载历史时不会错位，
 * 也能原样持久化到 localStorage。
 */

import { uid, fmtPrice, hexA, clamp } from './util.js';

const HANDLE_R = 4;

/* 量度标签的排版常量：10px 字号、行高 14、内边距 6/4 */
const FONT10 = '10px -apple-system, "SF Pro Text", "PingFang SC", sans-serif';
const PANEL_PAD_X = 6;
const PANEL_PAD_Y = 4;
const PANEL_LH = 14;

/**
 * 两个锚点之间的量度：价差、涨跌幅、跨了几根 K 线。
 *
 * - `pct` 以**先落笔的那个点**为基准（从高往低画 = 跌幅，从低往高画 = 涨幅），
 *   这正是用户画方框时的心智：落笔方向决定正负。
 * - `bars` **含首尾**：同一个 bar 内画完算 1 根，否则「框住 1 根」会显示成 0 根。
 * 纯函数（只依赖 chart.t2i），`test/unit-drawings.mjs` 直接调用。
 */
export function spanOf(chart, a, b) {
  const p0 = a.p;
  const p1 = b.p;
  const dp = p1 - p0;
  const pct = p0 ? (dp / p0) * 100 : 0;
  const i0 = chart.t2i(a.t);
  const i1 = chart.t2i(b.t);
  const bars = Math.max(1, Math.round(Math.abs(i1 - i0)) + 1);
  return { p0, p1, dp, pct, bars, up: dp >= 0 };
}

export const TOOLS = {
  trend: { name: '趋势线', points: 2, icon: 'trend' },
  ray: { name: '射线', points: 2, icon: 'ray' },
  hline: { name: '水平线', points: 1, icon: 'hline' },
  rect: { name: '矩形', points: 2, icon: 'rect' },
  fib: { name: '斐波那契', points: 2, icon: 'fib' },
  measure: { name: '测量尺', points: 2, icon: 'measure' },
};

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export class DrawingLayer {
  constructor(chart) {
    this.chart = chart;
    this.items = [];
    this.selected = null;
  }

  serialize() {
    return this.items.map((d) => ({
      type: d.type, pts: d.pts, color: d.color, width: d.width,
    }));
  }

  load(list) {
    this.items = (list || []).map((d) => ({
      id: uid('d'), type: d.type, pts: d.pts, color: d.color || '#2962ff',
      width: d.width || 1.5,
    }));
    this.selected = null;
  }

  add(type, pts, color = '#2962ff') {
    const item = { id: uid('d'), type, pts, color, width: 1.5 };
    this.items.push(item);
    this.selected = item.id;
    this.chart.emitChange();
    return item;
  }

  clear() {
    this.items = [];
    this.selected = null;
    this.chart.emitChange();
  }

  removeSelected() {
    if (!this.selected) return;
    this.items = this.items.filter((d) => d.id !== this.selected);
    this.selected = null;
    this.chart.emitChange();
  }

  get(id) { return this.items.find((d) => d.id === id) || null; }

  /** 屏幕坐标 → 命中项 */
  hitTest(x, y) {
    const { t2x, p2y } = this.chart.ctxHelpers();
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const d = this.items[i];
      const pts = d.pts.map((pt) => ({ x: t2x(pt.t), y: p2y(pt.p) }));
      if (d.type === 'hline') {
        if (Math.abs(y - pts[0].y) <= 4) return { id: d.id, part: 'body' };
        continue;
      }
      if (pts.length < 2) continue;
      const [a, b] = pts;
      if (d.type === 'rect') {
        const x1 = Math.min(a.x, b.x);
        const x2 = Math.max(a.x, b.x);
        const y1 = Math.min(a.y, b.y);
        const y2 = Math.max(a.y, b.y);
        const nearEdge = Math.abs(x - x1) <= 4 || Math.abs(x - x2) <= 4
          || Math.abs(y - y1) <= 4 || Math.abs(y - y2) <= 4;
        if (nearEdge && x >= x1 - 4 && x <= x2 + 4 && y >= y1 - 4 && y <= y2 + 4) {
          return { id: d.id, part: 'body' };
        }
        continue;
      }
      if (d.type === 'fib') {
        const yTop = Math.min(a.y, b.y);
        const yBot = Math.max(a.y, b.y);
        const x1 = Math.min(a.x, b.x) - 8;
        const x2 = Math.max(a.x, b.x) + 8;
        if (x >= x1 && x <= x2) {
          for (const lv of FIB_LEVELS) {
            const yy = yBot + (yTop - yBot) * lv;
            if (Math.abs(y - yy) <= 4) return { id: d.id, part: 'body' };
          }
        }
        continue;
      }
      // trend / ray / measure
      let end = b;
      if (d.type === 'ray') {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        if (dx !== 0) {
          const k = (this.chart.plotW - a.x) / dx;
          if (k > 0) end = { x: a.x + dx * k, y: a.y + dy * k };
        }
      }
      if (distToSegment(x, y, a.x, a.y, end.x, end.y) <= 5) return { id: d.id, part: 'body' };
    }
    return null;
  }

  /** 选中项的锚点手柄 */
  handles(d) {
    const { t2x, p2y } = this.chart.ctxHelpers();
    return d.pts.map((pt) => ({ x: t2x(pt.t), y: p2y(pt.p) }));
  }

  hitHandle(x, y) {
    const d = this.get(this.selected);
    if (!d) return null;
    const hs = this.handles(d);
    for (let i = 0; i < hs.length; i += 1) {
      if (Math.hypot(x - hs[i].x, y - hs[i].y) <= HANDLE_R + 3) return i;
    }
    return null;
  }

  render(ctx, theme, preview) {
    const { t2x, p2y } = this.chart.ctxHelpers();
    const digits = this.chart.digits;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (const d of this.items) {
      const pts = d.pts.map((pt) => ({ x: t2x(pt.t), y: p2y(pt.p) }));
      const isSel = d.id === this.selected;
      this.drawOne(ctx, d, pts, theme, isSel, digits);
    }

    if (preview && preview.pts.length) {
      // 预览：把光标位置也转成 {t,p} 作为第二个锚点。
      // 否则 fib/measure 在单点预览时读 d.pts[1] 会越界抛错（底部会弹「运行错误」）。
      const allPts = preview.pts.slice();
      if (preview.cursor) {
        const { x2t, y2p } = this.chart.ctxHelpers();
        // 预览点同样吸附到 bar 中心：鼠标滑过时框边逐根跳，不会卡在两根 K 线之间
        const snap = typeof this.chart.snapT === 'function'
          ? (t) => this.chart.snapT(t) : (t) => t;
        allPts.push({ t: snap(x2t(preview.cursor.x)), p: y2p(preview.cursor.y) });
      }
      const d = { type: preview.type, pts: allPts, color: '#2962ff', width: 1.5 };
      const pts = allPts.map((pt) => ({ x: t2x(pt.t), y: p2y(pt.p) }));
      this.drawOne(ctx, d, pts, theme, false, digits, true);
    }
    ctx.restore();
  }

  drawOne(ctx, d, pts, theme, selected, digits, isPreview = false) {
    const color = d.color || '#2962ff';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = d.width || 1.5;
    if (isPreview) ctx.setLineDash([5, 4]);

    const drawHandles = (list) => {
      if (!selected) return;
      for (const p of list) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, HANDLE_R, 0, Math.PI * 2);
        ctx.fillStyle = theme.bg;
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.fillStyle = color;
      ctx.lineWidth = d.width || 1.5;
    };

    if (d.type === 'hline') {
      const y = pts[0].y;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.chart.plotW, y);
      ctx.stroke();
      this.label(ctx, `${fmtPrice(d.pts[0].p, digits)}`, 4, y - 8, color, theme, 'left');
      drawHandles([pts[0]]);
      return;
    }

    if (pts.length < 2) {
      if (pts.length === 1) drawHandles(pts);
      return;
    }

    const a = pts[0];
    const b = pts[1];

    if (d.type === 'trend') {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      // 线上一律挂标签会糊成一片：选中、或正在拖第二点时才显示量度
      if (selected || isPreview) this.labelSegment(ctx, this.lineLines(d, theme), a, b, theme, color);
      drawHandles([a, b]);
      return;
    }

    if (d.type === 'ray') {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      let end = b;
      if (dx !== 0) {
        const k = (this.chart.plotW - a.x) / dx;
        if (k > 0) end = { x: a.x + dx * k, y: a.y + dy * k };
      } else {
        end = { x: a.x, y: dy >= 0 ? this.chart.plotH : 0 };
      }
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(end.x, end.y);
      ctx.stroke();
      if (selected || isPreview) this.labelSegment(ctx, this.lineLines(d, theme), a, b, theme, color);
      drawHandles([a, b]);
      return;
    }

    if (d.type === 'rect') {
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const y1 = Math.min(a.y, b.y);
      const y2 = Math.max(a.y, b.y);
      ctx.fillStyle = hexA(color, 0.1);
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      // 框内标注：价格范围 + 涨跌幅（按落笔方向定正负）+ 跨了几根 K 线
      const m = spanOf(this.chart, d.pts[0], d.pts[1]);
      this.labelBox(ctx, [
        { text: `${fmtPrice(m.p0, digits)} → ${fmtPrice(m.p1, digits)}`, color },
        { text: `${this.pctText(m)}   ${m.bars} 根`, color: this.dirColor(m, theme) },
      ], { x1, y1, x2, y2 }, theme, color);
      drawHandles([a, b]);
      return;
    }

    if (d.type === 'fib') {
      if (d.pts.length < 2) { drawHandles([a]); return; }
      const p0 = d.pts[0].p;
      const p1 = d.pts[1].p;
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const width = Math.max(x2 - x1, 90);
      for (const lv of FIB_LEVELS) {
        const price = p0 + (p1 - p0) * lv;
        const y = this.chart.ctxHelpers().p2y(price);
        ctx.strokeStyle = lv === 0 || lv === 1 ? color : hexA(color, 0.75);
        ctx.lineWidth = 1;
        ctx.setLineDash(lv === 0 || lv === 1 ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, y);
        ctx.lineTo(x1 + width + 30, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = hexA(color, 0.03 + lv * 0.02);
        const prev = FIB_LEVELS[FIB_LEVELS.indexOf(lv) - 1];
        if (prev !== undefined) {
          const py = this.chart.ctxHelpers().p2y(p0 + (p1 - p0) * prev);
          ctx.fillRect(x1, Math.min(py, y), width, Math.abs(py - y));
        }
        this.label(ctx, `${(lv * 100).toFixed(1)}%  ${fmtPrice(price, digits)}`,
          x1 + width + 34, y - 7, color, theme, 'left', true);
      }
      // 整段幅度（0% ↔ 100%）的量度：压在最高那条档位线上方，和档位标签错开
      const m = spanOf(this.chart, d.pts[0], d.pts[1]);
      const yTop = Math.min(this.chart.ctxHelpers().p2y(p0), this.chart.ctxHelpers().p2y(p1));
      const onScreen = x1 < this.chart.plotW && x1 + width + 34 > 0
        && yTop > 0 && yTop < this.chart.plotH;
      if (onScreen) {
        const cap = [{ text: `${this.pctText(m)}   ${m.bars} 根`, color: this.dirColor(m, theme) }];
        const capSize = this.textSize(ctx, cap);
        const capX = clamp(x1 + width + 34, 2, Math.max(2, this.chart.plotW - capSize.w - 2));
        this.panel(ctx, cap, capX, clamp(yTop - capSize.h - 16, 2, this.chart.plotH - capSize.h - 2),
          capSize.w, capSize.h, theme, color);
      }
      ctx.strokeStyle = color;
      ctx.setLineDash([]);
      drawHandles([a, b]);
      return;
    }

    if (d.type === 'measure') {
      if (d.pts.length < 2) { drawHandles([a]); return; }
      const m = spanOf(this.chart, d.pts[0], d.pts[1]);
      const col = m.up ? this.chart.colors.up : this.chart.colors.down;
      ctx.strokeStyle = col;
      ctx.fillStyle = hexA(col, 0.12);
      const x1 = Math.min(a.x, b.x);
      const x2 = Math.max(a.x, b.x);
      const y1 = Math.min(a.y, b.y);
      const y2 = Math.max(a.y, b.y);
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      ctx.setLineDash([]);
      const txt = `${this.pctText(m)}  ${fmtPrice(m.dp, digits)}  ·  ${m.bars} 根`;
      const vis = this.clipBox(x1, y1, x2, y2);
      if (vis) {
        this.label(ctx, txt, (vis.x1 + vis.x2) / 2, (vis.y1 + vis.y2) / 2, col, theme, 'center', false, true);
      }
      drawHandles([a, b]);
    }
  }

  /* -------- 量度标签：价差 / 涨跌幅 / 跨了几根 K 线 -------- */

  /** 「涨幅 3.21%」/「跌幅 6.95%」/「持平」，正负号由落笔方向决定 */
  pctText(m) {
    if (!Number.isFinite(m.pct)) return '--';
    if (m.dp === 0) return '持平';
    return `${m.dp > 0 ? '涨幅' : '跌幅'} ${Math.abs(m.pct).toFixed(2)}%`;
  }

  /** 涨用红、跌用绿（跟随 updown 设置），平盘用弱化色 */
  dirColor(m, theme) {
    if (m.dp === 0) return theme.muted;
    return m.dp > 0 ? this.chart.colors.up : this.chart.colors.down;
  }

  /** 线段类（趋势线 / 射线）的标签：只给斜率与时长，价格区间交给方框和测量尺 */
  lineLines(d, theme) {
    const m = spanOf(this.chart, d.pts[0], d.pts[1]);
    return [{ text: `${this.pctText(m)}   ${m.bars} 根`, color: this.dirColor(m, theme) }];
  }

  /** 量测多行标签的尺寸（10px 字号、行高 14） */
  textSize(ctx, lines) {
    ctx.save();
    ctx.font = FONT10;
    let w = 0;
    for (const l of lines) w = Math.max(w, ctx.measureText(l.text).width);
    ctx.restore();
    return { w: w + PANEL_PAD_X * 2, h: lines.length * PANEL_LH + PANEL_PAD_Y * 2 - 2 };
  }

  /** 主题底色的多行标签面板；(bx, by) 是左上角 */
  panel(ctx, lines, bx, by, w, h, theme, border) {
    ctx.save();
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bx, by, w, h, 3);
    else ctx.rect(bx, by, w, h);
    ctx.globalAlpha = 0.96;
    ctx.fillStyle = theme.bg;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (border) {
      ctx.strokeStyle = hexA(border, 0.45);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.font = FONT10;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((l, i) => {
      ctx.fillStyle = l.color;
      ctx.fillText(l.text, bx + w / 2, by + PANEL_PAD_Y + PANEL_LH / 2 + i * PANEL_LH);
    });
    ctx.restore();
  }

  /** 图形矩形与绘图区的交集；整块跑到视口外就返回 null（别把标签钉在边上） */
  clipBox(x1, y1, x2, y2) {
    const L = Math.max(Math.min(x1, x2), 0);
    const R = Math.min(Math.max(x1, x2), this.chart.plotW);
    const T = Math.max(Math.min(y1, y2), 0);
    const B = Math.min(Math.max(y1, y2), this.chart.plotH);
    if (R - L <= 0 || B - T <= 0) return null;
    return { x1: L, y1: T, x2: R, y2: B };
  }

  /** 把标签放进方框（可见部分）正中；框装不下就贴到框外（上方优先） */
  labelBox(ctx, lines, box, theme, border) {
    const vis = this.clipBox(box.x1, box.y1, box.x2, box.y2);
    if (!vis) return;
    const { w, h } = this.textSize(ctx, lines);
    const bw = vis.x2 - vis.x1;
    const bh = vis.y2 - vis.y1;
    const cx = (vis.x1 + vis.x2) / 2;
    let by;
    if (w + 8 <= bw && h + 8 <= bh) {
      by = (vis.y1 + vis.y2) / 2 - h / 2;
    } else {
      // 原点可能在视口外：贴上方之前先确认「可见的」上边界有位置
      by = vis.y1 - h - 6 >= 2 ? vis.y1 - h - 6 : vis.y2 + 6;
    }
    const bx = clamp(cx - w / 2, 2, Math.max(2, this.chart.plotW - w - 2));
    by = clamp(by, 2, Math.max(2, this.chart.plotH - h - 2));
    this.panel(ctx, lines, bx, by, w, h, theme, border);
  }

  /** 沿线段中点的法线方向挂标签（屏幕 y 向下，所以朝上的那侧才是「线上方」） */
  labelSegment(ctx, lines, a, b, theme, border) {
    const { w, h } = this.textSize(ctx, lines);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let nx = -dy / len;
    let ny = dx / len;
    if (ny > 0) { nx = -nx; ny = -ny; }
    const gap = h / 2 + 6;
    const bx = clamp((a.x + b.x) / 2 + nx * gap - w / 2, 2, Math.max(2, this.chart.plotW - w - 2));
    const by = clamp((a.y + b.y) / 2 + ny * gap - h / 2, 2, Math.max(2, this.chart.plotH - h - 2));
    this.panel(ctx, lines, bx, by, w, h, theme, border);
  }

  label(ctx, text, x, y, color, theme, align = 'left', small = false, centered = false) {
    ctx.save();
    ctx.font = `${small ? 10 : 11}px -apple-system, "SF Pro Text", "PingFang SC", sans-serif`;
    ctx.textAlign = align === 'center' ? 'center' : 'left';
    ctx.textBaseline = 'middle';
    const padX = 4;
    const w = ctx.measureText(text).width + padX * 2;
    const h = small ? 15 : 17;
    let bx = x;
    if (align === 'center') bx = x - w / 2;
    // 不要越过右侧价格轴
    const maxX = this.chart.plotW - w - 2;
    if (bx > maxX) bx = maxX;
    if (bx < 2) bx = 2;
    const by = y;
    ctx.fillStyle = theme.bg;
    ctx.globalAlpha = 0.96;
    ctx.fillRect(bx, by - h / 2, w, h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    // 居中时必须以面板中心为锚点：以前按 bx+padX 画，文字整体左移半个身位
    ctx.fillText(text, align === 'center' ? bx + w / 2 : bx + padX, by);
    ctx.restore();
  }
}
