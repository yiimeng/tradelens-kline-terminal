/* 触屏 K 线引擎
 *
 * 单 canvas 全量重绘（可见 100~200 根，iPhone 上单帧 2~4ms，够用）。
 * 手势模型：
 *   · 单指拖动 = 平移；松手带惯性
 *   · 双指捏合 = 缩放（以两指中点为锚）
 *   · 长按 380ms = 进入十字光标，之后拖动移动光标；点一下退出
 *   · 双击 = 复位到最新
 * 桌面版的画线、多图表联动等不在移动端范围内。
 */

import { clamp, niceStep, fmtPrice, fmtVol, fmtAxisTime, fmtFullTime, priceDigits, digitsForStep, hexA } from './util.js';
import { volumeProfile } from './indicators.js';

const FONT = '-apple-system, "SF Pro Text", "PingFang SC", "Helvetica Neue", Arial, sans-serif';

const THEME = {
  dark: {
    bg: '#0e1015',
    grid: '#1a1f29',
    border: '#232833',
    text: '#c9cfdb',
    axis: '#79828f',
    labelBg: '#2a303d',
    labelText: '#ffffff',
    watermark: 'rgba(233,236,243,0.045)',
    cardBg: 'rgba(24,29,39,0.94)',
    cardBorder: 'rgba(255,255,255,0.07)',
    vol: 'rgba(150,160,180,0.5)',
  },
  light: {
    bg: '#ffffff',
    grid: '#eef1f6',
    border: '#e2e7f0',
    text: '#3d4553',
    axis: '#8a93a3',
    labelBg: '#2a303d',
    labelText: '#ffffff',
    watermark: 'rgba(18,23,34,0.05)',
    cardBg: 'rgba(255,255,255,0.96)',
    cardBorder: 'rgba(18,23,34,0.08)',
    vol: 'rgba(140,150,170,0.45)',
  },
};

function rr(ctx, x, y, w, h, r) {
  const k = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + k, y);
  ctx.arcTo(x + w, y, x + w, y + h, k);
  ctx.arcTo(x + w, y + h, x, y + h, k);
  ctx.arcTo(x, y + h, x, y, k);
  ctx.arcTo(x, y, x + w, y, k);
  ctx.closePath();
}

export class Chart {
  constructor(canvas, opts = {}) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    // 外汇固定 4 位小数：自动推断会把 1.1140 写成 1.114
    this.priceDigits = null;
    this.bars = [];
    this.main = [];
    this.subs = [];
    this.profile = null;
    this.prefs = {
      up: '#26a69a',
      down: '#ef5350',
      grid: true,
      log: false,
      theme: 'dark',
      ...(opts.prefs || {}),
    };
    this.view = { count: 120, end: 0 };
    this.cross = null;
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this._ptrs = new Map();
    this._gesture = null;
    this._lpTimer = 0;
    this._raf = 0;
    this._lastTap = 0;
    this._anim = 0;
    this._hintCb = opts.onFirstInteract || null;
    this._bind();
    this.resize();
  }

  /* ---------------- 生命周期 ---------------- */

  resize() {
    const rect = this.cv.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.cv.width = Math.round(w * dpr);
    this.cv.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  setPrefs(p) {
    this.prefs = { ...this.prefs, ...p };
    this.draw();
  }

  setBars(bars, { keepView = false } = {}) {
    const prevCount = this.view.count;
    const prevEnd = this.view.end;
    const prevLen = this.bars.length;
    this.bars = Array.isArray(bars) ? bars : [];
    if (!this.bars.length) {
      this.view = { count: 120, end: 0 };
    } else if (keepView && prevEnd > 0 && prevLen > 0) {
      // 增量刷新时保持「距离最新多少根」不变，用户在看历史就别被拽回右侧
      const offset = prevLen - prevEnd;
      this.view = {
        count: clamp(prevCount, 20, Math.max(20, this.bars.length)),
        end: clamp(this.bars.length - offset, 20, this.bars.length),
      };
    } else {
      this.view = {
        count: clamp(prevCount || 120, 20, Math.max(20, Math.min(260, this.bars.length))),
        end: this.bars.length,
      };
    }
    this.cross = null;
    this.draw();
  }

  setIndicators(computed) {
    this.main = [];
    this.subs = [];
    this.profile = null;
    for (const ind of computed || []) {
      if (ind.pane === 'sub') {
        this.subs.push(ind);
        continue;
      }
      for (const s of ind.series || []) {
        if (s.type === 'profile') {
          this.profile = { ...s.params, label: ind.label };
        } else {
          this.main.push(s);
        }
      }
    }
    this.draw();
  }

  resetView() {
    this.view = { count: clamp(120, 20, Math.max(20, this.bars.length)), end: this.bars.length };
    this.cross = null;
    this.draw();
  }

  /* ---------------- 布局 ---------------- */

  /** 价格文本统一位数：优先本次 _paint 按刻度步长算出的值 */
  _digitsForPrice(v) {
    return this.axisDigits ?? this.priceDigits ?? priceDigits(v);
  }

  _axisW() {
    const last = this.bars.length ? this.bars[this.bars.length - 1].c : 0;
    const digits = this._digitsForPrice(last);
    const sample = fmtPrice(last, digits);
    // 下限 56：USDC/USDT 的 1.00080 这类 5 位标签要放得下
    return clamp(Math.round(sample.length * 6.4 + 14), 56, 84);
  }

  _layout() {
    const W = this.w;
    const H = this.h;
    const axisW = this._axisW();
    const axisH = 20;
    const x0 = 6;
    const x1 = W - axisW;
    const plotW = Math.max(20, x1 - x0);
    const top = 4;
    const nSub = this.subs.length;
    let gap = 7;
    let subH = nSub ? clamp(Math.round(H * 0.165), 58, 96) : 0;
    let mainH = H - axisH - top - nSub * (subH + gap);
    if (mainH < 110 && nSub) {
      const need = 110 - mainH;
      subH = Math.max(46, subH - Math.ceil(need / nSub));
      mainH = H - axisH - top - nSub * (subH + gap);
    }
    return { W, H, axisW, axisH, x0, x1, plotW, top, mainH: Math.max(60, mainH), subH, gap, nSub };
  }

  _x(i, L) {
    const { count, end } = this.view;
    const start = end - count;
    const bw = L.plotW / count;
    return L.x0 + (i - start + 0.5) * bw;
  }

  _barW(L) {
    return L.plotW / this.view.count;
  }

  _visibleRange(L) {
    const { count, end } = this.view;
    const start = end - count;
    const from = Math.max(0, Math.floor(start) - 1);
    const to = Math.min(this.bars.length - 1, Math.ceil(end) + 1);
    return { from, to, start, bw: L.plotW / count };
  }

  _priceRange(L) {
    const { from, to } = this._visibleRange(L);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i <= to; i += 1) {
      const b = this.bars[i];
      if (!b) continue;
      if (b.l < lo) lo = b.l;
      if (b.h > hi) hi = b.h;
    }
    for (const s of this.main) {
      if (s.overlay) continue;
      const arr = s.values || (s.type === 'band' ? null : null);
      if (s.type === 'band') {
        for (let i = from; i <= to; i += 1) {
          const u = s.upper && s.upper[i];
          const d = s.lower && s.lower[i];
          if (Number.isFinite(u) && u > hi) hi = u;
          if (Number.isFinite(d) && d < lo) lo = d;
        }
        continue;
      }
      if (!arr) continue;
      for (let i = from; i <= to; i += 1) {
        const v = arr[i];
        if (!Number.isFinite(v)) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 0, hi: 1 };
    if (hi === lo) { hi = lo + Math.abs(lo || 1) * 0.01; lo -= Math.abs(lo || 1) * 0.01; }
    const pad = (hi - lo) * 0.06;
    return { lo: lo - pad, hi: hi + pad };
  }

  _yScale(L) {
    const { lo, hi } = this._priceRange(L);
    const top = L.top;
    const h = L.mainH;
    if (this.prefs.log && lo > 0) {
      const l0 = Math.log10(lo);
      const l1 = Math.log10(hi);
      return {
        lo, hi,
        y: (p) => (p > 0 ? top + ((l1 - Math.log10(p)) / (l1 - l0)) * h : NaN),
        price: (y) => 10 ** (l1 - ((y - top) / h) * (l1 - l0)),
      };
    }
    return {
      lo, hi,
      y: (p) => top + ((hi - p) / (hi - lo)) * h,
      price: (y) => hi - ((y - top) / h) * (hi - lo),
    };
  }

  /* ---------------- 绘制 ---------------- */

  draw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._paint();
    });
  }

  _paint() {
    const ctx = this.ctx;
    const T = THEME[this.prefs.theme] || THEME.dark;
    const L = this._layout();
    ctx.fillStyle = T.bg;
    ctx.fillRect(0, 0, this.w, this.h);

    if (!this.bars.length) {
      this._drawEmpty(T);
      return;
    }

    const Y = this._yScale(L);
    // 刻度步长决定价格位数：USDC/USDT 这类 1.0000x 稳定币对步长 0.0001，
    // 3 位小数会把所有刻度都写成 1.001。统一下发到后面所有价格文本。
    this.axisDigits = digitsForStep(niceStep(Y.hi - Y.lo, 5),
      this.priceDigits ?? priceDigits(Y.hi));
    const vis = this._visibleRange(L);

    this._drawGrid(L, Y, T, vis);
    this._drawWatermark(L, T);

    // 主图裁剪：指标/蜡烛都不能画到价格轴和副图上去
    ctx.save();
    ctx.beginPath();
    ctx.rect(L.x0, L.top - 1, L.plotW, L.mainH + 2);
    ctx.clip();
    if (this.profile) this._drawProfile(L, Y, T);
    this._drawMainSeries(L, Y, T, vis);
    this._drawCandles(L, Y, T, vis);
    ctx.restore();

    this._drawPriceAxis(L, Y, T);
    this._drawTimeAxis(L, T, vis);
    this._drawLastPrice(L, Y, T);
    if (!this.cross) this._drawLegend(L, T);
    this._drawSubPanes(L, T, vis);
    if (this.cross) this._drawCrosshair(L, Y, T);
  }

  _drawEmpty(T) {
    const ctx = this.ctx;
    ctx.fillStyle = T.axis;
    ctx.font = `13px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('暂无数据', this.w / 2, this.h / 2);
  }

  _drawGrid(L, Y, T, vis) {
    const ctx = this.ctx;
    if (!this.prefs.grid) return;
    ctx.strokeStyle = T.grid;
    ctx.lineWidth = 1;
    const { lo, hi } = Y;
    const step = niceStep(hi - lo, 5);
    const first = Math.ceil(lo / step) * step;
    ctx.beginPath();
    for (let p = first; p <= hi; p += step) {
      const y = Math.round(Y.y(p)) + 0.5;
      if (y < L.top || y > L.top + L.mainH) continue;
      ctx.moveTo(L.x0, y);
      ctx.lineTo(L.x1, y);
    }
    // 时间网格
    const bw = vis.bw;
    const stride = Math.max(1, Math.ceil(76 / bw));
    const startIdx = Math.ceil(vis.start / stride) * stride;
    for (let i = startIdx; i < this.view.end; i += stride) {
      if (i < 0 || i >= this.bars.length) continue;
      const x = Math.round(this._x(i, L)) + 0.5;
      if (x < L.x0 || x > L.x1) continue;
      ctx.moveTo(x, L.top);
      ctx.lineTo(x, L.top + L.mainH);
    }
    ctx.stroke();
  }

  _drawWatermark(L, T) {
    const ctx = this.ctx;
    const name = this.symbolLabel || '';
    if (!name) return;
    ctx.save();
    ctx.fillStyle = T.watermark;
    ctx.font = `700 ${Math.min(46, L.plotW / 7)}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(name, L.x0 + L.plotW / 2, L.top + L.mainH / 2);
    ctx.restore();
  }

  _drawCandles(L, Y, T, vis) {
    const ctx = this.ctx;
    const bw = vis.bw;
    const cw = Math.max(1, Math.min(14, bw * 0.72));
    const up = this.prefs.up;
    const down = this.prefs.down;
    for (let i = vis.from; i <= vis.to; i += 1) {
      const b = this.bars[i];
      if (!b) continue;
      const x = this._x(i, L);
      if (x < L.x0 - bw || x > L.x1 + bw) continue;
      const rising = b.c >= b.o;
      const col = rising ? up : down;
      const yo = Y.y(b.o);
      const yc = Y.y(b.c);
      const yh = Y.y(b.h);
      const yl = Y.y(b.l);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1;
      const cx = Math.round(x) + (cw % 2 === 0 ? 0 : 0.5);
      ctx.beginPath();
      ctx.moveTo(cx, yh);
      ctx.lineTo(cx, yl);
      ctx.stroke();
      const top = Math.min(yo, yc);
      const hgt = Math.max(1, Math.abs(yc - yo));
      if (cw <= 2) {
        ctx.fillRect(cx - 0.5, top, 1.5, hgt);
      } else {
        ctx.fillRect(x - cw / 2, top, cw, hgt);
      }
    }
  }

  _drawMainSeries(L, Y, T, vis) {
    const ctx = this.ctx;
    for (const s of this.main) {
      if (s.type === 'hist') {
        const h = (s.overlay || 0.2) * L.mainH;
        this._drawHist(L, s, { y: L.top + L.mainH - h, h }, vis, T, L.top + L.mainH);
        continue;
      }
      if (s.type === 'band') {
        this._drawBand(L, s, Y, vis);
        continue;
      }
      if (s.type === 'line') this._drawLine(L, s, Y.y, vis, s.color, s.width, s.dash, s.alpha);
    }
  }

  _drawBand(L, s, Y, vis) {
    const ctx = this.ctx;
    let started = false;
    ctx.beginPath();
    for (let i = vis.from; i <= vis.to; i += 1) {
      const u = s.upper && s.upper[i];
      if (!Number.isFinite(u)) { started = false; continue; }
      const x = this._x(i, L);
      const y = Y.y(u);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    for (let i = vis.to; i >= vis.from; i -= 1) {
      const d = s.lower && s.lower[i];
      if (!Number.isFinite(d)) continue;
      ctx.lineTo(this._x(i, L), Y.y(d));
    }
    ctx.closePath();
    ctx.fillStyle = hexA(s.color || '#3b82f6', s.alpha || 0.07);
    ctx.fill();
  }

  _drawLine(L, s, yFn, vis, color, width = 1.3, dash, alpha = 1) {
    const ctx = this.ctx;
    const vals = s.values;
    if (!Array.isArray(vals)) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color || '#888';
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    let started = false;
    for (let i = vis.from; i <= vis.to; i += 1) {
      const v = vals[i];
      if (!Number.isFinite(v)) { started = false; continue; }
      const x = this._x(i, L);
      const y = yFn(v);
      if (!Number.isFinite(y)) { started = false; continue; }
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  /** 柱状：主图成交量（overlay 高度）与副图 MACD 共用。zeroY 为柱子的基准线 */
  _drawHist(L, s, rect, vis, T, zeroY) {
    const ctx = this.ctx;
    const vals = s.values;
    if (!Array.isArray(vals)) return;
    let mx = 0;
    for (let i = vis.from; i <= vis.to; i += 1) {
      const v = Math.abs(vals[i] || 0);
      if (v > mx) mx = v;
    }
    if (!(mx > 0)) return;
    const base = Number.isFinite(zeroY) ? zeroY : rect.y + rect.h;
    const scaleH = s.colorBySign ? rect.h / 2 : rect.h;
    const bw = this._barW(L);
    const cw = Math.max(1, Math.min(14, bw * 0.72));
    for (let i = vis.from; i <= vis.to; i += 1) {
      const v = vals[i];
      if (!Number.isFinite(v)) continue;
      const x = this._x(i, L);
      const h = Math.max(1, (Math.abs(v) / mx) * scaleH);
      let col = s.color || T.vol;
      if (s.colorByBar) {
        const b = this.bars[i];
        col = hexA(b && b.c >= b.o ? this.prefs.up : this.prefs.down, s.alpha || 0.5);
      } else if (s.colorBySign) {
        col = hexA(v >= 0 ? this.prefs.up : this.prefs.down, 0.55);
      } else if (s.alpha) {
        col = hexA(col, s.alpha);
      }
      ctx.fillStyle = col;
      if (v >= 0) ctx.fillRect(x - cw / 2, base - h, cw, h);
      else ctx.fillRect(x - cw / 2, base, cw, h);
    }
  }

  _drawProfile(L, Y, T) {
    const ctx = this.ctx;
    const vis = this._visibleRange(L);
    const from = Math.max(0, Math.floor(vis.start));
    const to = Math.min(this.bars.length - 1, Math.ceil(this.view.end) - 1);
    const slice = this.bars.slice(from, to + 1);
    if (slice.length < 5) return;
    const p = this.profile;
    const vp = volumeProfile(slice, {
      rows: p.rows || 100,
      log: this.prefs.log,
      quote: p.quote !== false,
      delta: p.delta !== false,
    });
    if (!vp) return;

    const widthPct = (p.width || 45) / 100;
    const maxW = L.plotW * 0.32 * (widthPct / 0.45);
    const rowH = L.mainH / vp.rows;
    const right = L.x1 - 2;

    // 价值区底色
    const yVA = Y.y(vp.vaHigh);
    const yVB = Y.y(vp.vaLow);
    ctx.fillStyle = hexA('#3b82f6', 0.045);
    ctx.fillRect(right - maxW, Math.min(yVA, yVB), maxW, Math.abs(yVB - yVA));

    for (let k = 0; k < vp.rows; k += 1) {
      const t = vp.total[k];
      if (!(t > 0)) continue;
      const w = (t / vp.mx) * maxW;
      const price = vp.priceAt(k + 0.5);
      const y = Y.y(price);
      if (!Number.isFinite(y)) continue;
      const h = Math.max(1, rowH - 0.6);
      if (p.delta !== false && vp.buy[k] + vp.sell[k] > 0) {
        const bw = (w * vp.buy[k]) / (vp.buy[k] + vp.sell[k]);
        ctx.fillStyle = hexA(this.prefs.up, 0.28);
        ctx.fillRect(right - bw, y - h / 2, bw, h);
        ctx.fillStyle = hexA(this.prefs.down, 0.28);
        ctx.fillRect(right - w, y - h / 2, w - bw, h);
      } else {
        ctx.fillStyle = hexA('#8892a6', 0.28);
        ctx.fillRect(right - w, y - h / 2, w, h);
      }
    }

    // POC
    const yPoc = Y.y(vp.pocPrice);
    if (Number.isFinite(yPoc)) {
      ctx.save();
      ctx.strokeStyle = hexA('#f59e0b', 0.85);
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(right - maxW - 10, yPoc);
      ctx.lineTo(right, yPoc);
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawPriceAxis(L, Y, T) {
    const ctx = this.ctx;
    const { lo, hi } = Y;
    const step = niceStep(hi - lo, 5);
    const first = Math.ceil(lo / step) * step;
    const digits = this._digitsForPrice(hi);
    ctx.fillStyle = T.axis;
    ctx.font = `10.5px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let p = first; p <= hi; p += step) {
      const y = Y.y(p);
      if (y < L.top + 6 || y > L.top + L.mainH - 4) continue;
      ctx.fillText(fmtPrice(p, digits), L.x1 + 6, y);
    }
    // 轴分隔线
    ctx.strokeStyle = T.border;
    ctx.beginPath();
    ctx.moveTo(L.x1 + 0.5, 0);
    ctx.lineTo(L.x1 + 0.5, this.h);
    ctx.stroke();
  }

  _drawTimeAxis(L, T, vis) {
    const ctx = this.ctx;
    const bw = vis.bw;
    const stride = Math.max(1, Math.ceil(76 / bw));
    const startIdx = Math.ceil(vis.start / stride) * stride;
    const y = this.h - L.axisH / 2;
    ctx.fillStyle = T.axis;
    ctx.font = `10.5px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = startIdx; i < this.view.end; i += stride) {
      if (i < 0 || i >= this.bars.length) continue;
      const x = this._x(i, L);
      if (x < L.x0 + 18 || x > L.x1 - 18) continue;
      ctx.fillText(fmtAxisTime(this.bars[i].t, this.interval), x, y);
    }
    ctx.strokeStyle = T.border;
    ctx.beginPath();
    ctx.moveTo(0, this.h - L.axisH + 0.5);
    ctx.lineTo(L.x1, this.h - L.axisH + 0.5);
    ctx.stroke();
  }

  _drawLastPrice(L, Y, T) {
    const last = this.bars[this.bars.length - 1];
    if (!last) return;
    const ctx = this.ctx;
    const y = Y.y(last.c);
    if (!Number.isFinite(y) || y < L.top || y > L.top + L.mainH) return;
    const up = last.c >= last.o;
    const col = up ? this.prefs.up : this.prefs.down;
    ctx.save();
    ctx.strokeStyle = hexA(col, 0.7);
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(L.x0, y);
    ctx.lineTo(L.x1, y);
    ctx.stroke();
    ctx.restore();

    const txt = fmtPrice(last.c, this._digitsForPrice(last.c));
    ctx.font = `600 10.5px ${FONT}`;
    const w = ctx.measureText(txt).width + 10;
    ctx.fillStyle = col;
    rr(ctx, L.x1 + 1, y - 8, Math.max(w, L.axisW - 2), 16, 4);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, L.x1 + 5, y);
  }

  /** 主图图例：手机上没有侧栏，指标名靠这一行认 */
  _drawLegend(L, T) {
    const items = [];
    for (const s of this.main) {
      if (s.type !== 'line' || s.overlay || !s.label) continue;
      items.push({ label: s.label, color: s.color || T.axis });
    }
    if (this.profile && this.profile.label) items.push({ label: this.profile.label, color: '#f59e0b' });
    if (!items.length) return;

    const ctx = this.ctx;
    ctx.save();
    ctx.font = `10px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let x = L.x0 + 3;
    const y = L.top + 9;
    for (const it of items) {
      const w = ctx.measureText(it.label).width;
      if (x + w + 12 > L.x1 - 4) break;
      ctx.fillStyle = it.color;
      ctx.beginPath();
      ctx.arc(x + 2.5, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = T.axis;
      ctx.fillText(it.label, x + 8, y);
      x += w + 16;
    }
    ctx.restore();
  }

  _drawSubPanes(L, T, vis) {
    const ctx = this.ctx;
    let y = L.top + L.mainH + L.gap;
    for (const sub of this.subs) {
      const rect = { x: L.x0, y, w: L.plotW, h: L.subH };
      ctx.save();
      // 分隔
      ctx.strokeStyle = T.border;
      ctx.beginPath();
      ctx.moveTo(0, y - L.gap / 2 + 0.5);
      ctx.lineTo(L.x1, y - L.gap / 2 + 0.5);
      ctx.stroke();

      // 值域
      let lo = Infinity;
      let hi = -Infinity;
      for (const s of sub.series) {
        if (!Array.isArray(s.values)) continue;
        for (let i = vis.from; i <= vis.to; i += 1) {
          const v = s.values[i];
          if (!Number.isFinite(v)) continue;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      if (sub.fixedScale) { lo = sub.fixedScale[0]; hi = sub.fixedScale[1]; }
      if (sub.zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) { lo = lo || 0; hi = (lo || 0) + 1; }
      // 固定值域（RSI/KDJ 的 0~100）不要再留白，否则会标出 -12 / 112 这种不存在的刻度
      const pad = sub.fixedScale ? 0 : (hi - lo) * 0.12;
      const vlo = lo - pad;
      const vhi = hi + pad;
      const yOf = (v) => rect.y + rect.h - ((v - vlo) / (vhi - vlo)) * rect.h;

      // 参考线
      if (sub.guides && sub.guides.length) {
        ctx.strokeStyle = hexA(T.axis, 0.28);
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        for (const g of sub.guides) {
          if (g < vlo || g > vhi) continue;
          const gy = Math.round(yOf(g)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(rect.x, gy);
          ctx.lineTo(rect.x + rect.w, gy);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
      if (sub.zero) {
        const zy = Math.round(yOf(0)) + 0.5;
        ctx.strokeStyle = hexA(T.axis, 0.4);
        ctx.beginPath();
        ctx.moveTo(rect.x, zy);
        ctx.lineTo(rect.x + rect.w, zy);
        ctx.stroke();
      }

      // 序列
      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y - 1, rect.w, rect.h + 2);
      ctx.clip();
      for (const s of sub.series) {
        if (s.type === 'hist') {
          this._drawHist(L, s, { y: rect.y, h: rect.h }, vis, T, yOf(0));
        } else if (s.type === 'line') {
          this._drawLine(L, s, yOf, vis, s.color, s.width, s.dash, s.alpha);
        }
      }
      ctx.restore();

      // 名称
      ctx.fillStyle = T.axis;
      ctx.font = `10.5px ${FONT}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(sub.label, L.x0 + 2, rect.y + 2);

      // 刻度：只画最高/最低两个，避免拥挤
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const dg = Math.abs(vhi) < 10 ? 3 : 2;
      ctx.fillText(fmtPrice(vhi, dg), L.x1 + 6, rect.y + 6);
      ctx.fillText(fmtPrice(vlo, dg), L.x1 + 6, rect.y + rect.h - 6);
      ctx.restore();
      y += L.subH + L.gap;
    }
  }

  /* ---------------- 十字光标 ---------------- */

  _drawCrosshair(L, Y, T) {
    const ctx = this.ctx;
    const idx = clamp(Math.round(this.cross.i), 0, this.bars.length - 1);
    const b = this.bars[idx];
    if (!b) return;
    const x = clamp(this._x(idx, L), L.x0, L.x1);
    const y = clamp(this.cross.y, L.top, L.top + L.mainH);

    ctx.save();
    ctx.strokeStyle = hexA('#8b95a7', 0.85);
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, L.top);
    ctx.lineTo(x + 0.5, this.h - L.axisH);
    ctx.moveTo(L.x0, y + 0.5);
    ctx.lineTo(L.x1, y + 0.5);
    ctx.stroke();
    ctx.restore();

    // 价格标签
    const price = Y.price(y);
    const txt = fmtPrice(price, this._digitsForPrice(price));
    ctx.font = `600 10.5px ${FONT}`;
    const w = ctx.measureText(txt).width + 10;
    ctx.fillStyle = T.labelBg;
    rr(ctx, L.x1 + 1, y - 8, Math.max(w, L.axisW - 2), 16, 4);
    ctx.fill();
    ctx.fillStyle = T.labelText;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, L.x1 + 5, y);

    // 时间标签
    const tTxt = fmtAxisTime(b.t, this.interval);
    ctx.font = `600 10.5px ${FONT}`;
    const tw = ctx.measureText(tTxt).width + 14;
    let tx = clamp(x - tw / 2, 2, L.x1 - tw);
    ctx.fillStyle = T.labelBg;
    rr(ctx, tx, this.h - L.axisH + 1, tw, L.axisH - 2, 4);
    ctx.fill();
    ctx.fillStyle = T.labelText;
    ctx.textAlign = 'center';
    ctx.fillText(tTxt, tx + tw / 2, this.h - L.axisH / 2);

    // 读数卡
    this._drawReadout(L, T, b, idx);
  }

  _drawReadout(L, T, b, idx) {
    const ctx = this.ctx;
    const prev = idx > 0 ? this.bars[idx - 1] : null;
    const chg = prev ? ((b.c - prev.c) / prev.c) * 100 : 0;
    const up = b.c >= b.o;
    const col = up ? this.prefs.up : this.prefs.down;
    const d = this._digitsForPrice(b.c);

    const lines = [
      fmtFullTime(b.t, this.interval),
      `开 ${fmtPrice(b.o, d)}   高 ${fmtPrice(b.h, d)}`,
      `低 ${fmtPrice(b.l, d)}   收 ${fmtPrice(b.c, d)}`,
      `涨跌 ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%   量 ${fmtVol(b.v)}`,
    ];

    ctx.save();
    ctx.font = `11px ${FONT}`;
    let maxW = 0;
    for (const t of lines) maxW = Math.max(maxW, ctx.measureText(t).width);
    const padX = 9;
    const lh = 15;
    const boxW = Math.min(L.plotW - 12, maxW + padX * 2);
    const boxH = lines.length * lh + 10;
    const bx = L.x0 + 4;
    const by = L.top + 4;

    ctx.fillStyle = T.cardBg;
    ctx.strokeStyle = T.cardBorder;
    ctx.lineWidth = 1;
    rr(ctx, bx, by, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let i = 0; i < lines.length; i += 1) {
      ctx.fillStyle = i === 0 ? T.axis : i === 3 ? col : T.text;
      ctx.font = `${i === 0 ? '' : '500 '}11px ${FONT}`;
      ctx.fillText(lines[i], bx + padX, by + 5 + i * lh, boxW - padX * 2);
    }
    ctx.restore();
  }

  /* ---------------- 手势 ---------------- */

  _bind() {
    const el = this.cv;
    el.addEventListener('pointerdown', (e) => this._down(e), { passive: false });
    el.addEventListener('pointermove', (e) => this._move(e), { passive: false });
    el.addEventListener('pointerup', (e) => this._up(e));
    el.addEventListener('pointercancel', (e) => this._up(e));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  _pos(e) {
    const r = this.cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _down(e) {
    e.preventDefault();
    const p = this._pos(e);
    this._ptrs.set(e.pointerId, p);
    try { this.cv.setPointerCapture(e.pointerId); } catch { /* ignore */ }

    if (this._anim) { cancelAnimationFrame(this._anim); this._anim = 0; }

    if (this._ptrs.size === 1) {
      const L = this._layout();
      this._gesture = {
        mode: 'pending',
        x0: p.x,
        y0: p.y,
        end0: this.view.end,
        count0: this.view.count,
        lastX: p.x,
        lastT: performance.now(),
        vx: 0,
        moved: false,
        inPlot: p.x <= L.x1 && p.y <= this.h,
      };
      clearTimeout(this._lpTimer);
      this._lpTimer = setTimeout(() => {
        if (!this._gesture || this._gesture.moved) return;
        this._gesture.mode = 'cross';
        this._setCrossFromPoint(p);
        this._hint();
      }, 380);
    } else if (this._ptrs.size === 2) {
      clearTimeout(this._lpTimer);
      const [a, b] = [...this._ptrs.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      this._gesture = {
        mode: 'pinch',
        dist0: Math.max(10, dist),
        count0: this.view.count,
        end0: this.view.end,
        midX: (a.x + b.x) / 2,
        moved: true,
      };
      this.cross = null;
    }
  }

  _move(e) {
    if (!this._ptrs.has(e.pointerId)) return;
    e.preventDefault();
    const p = this._pos(e);
    this._ptrs.set(e.pointerId, p);
    const g = this._gesture;
    if (!g) return;

    if (g.mode === 'pinch' && this._ptrs.size >= 2) {
      const [a, b] = [...this._ptrs.values()];
      const dist = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
      const L = this._layout();
      const ratio = g.dist0 / dist;
      const maxCount = Math.max(20, Math.min(400, this.bars.length));
      const count = clamp(g.count0 * ratio, 20, maxCount);
      const start0 = g.end0 - g.count0;
      const anchor = start0 + (g.midX - L.x0) / (L.plotW / g.count0);
      const start = anchor - (g.midX - L.x0) / (L.plotW / count);
      this.view.count = count;
      this.view.end = clamp(start + count, Math.min(count, this.bars.length), this.bars.length);
      this.draw();
      return;
    }

    if (g.mode === 'cross') {
      this._setCrossFromPoint(p);
      return;
    }

    const dx = p.x - g.x0;
    if (!g.moved && Math.abs(dx) > 5) {
      g.moved = true;
      g.mode = 'pan';
      clearTimeout(this._lpTimer);
    }
    if (g.mode === 'pan') {
      const L = this._layout();
      const bw = L.plotW / g.count0;
      const end = clamp(g.end0 - dx / bw, Math.min(g.count0, this.bars.length), this.bars.length);
      const now = performance.now();
      const dt = Math.max(8, now - g.lastT);
      // 速度用「根/毫秒」，松手后按帧衰减，才是真实的手感
      g.vx = clamp((end - this.view.end) / dt, -1.2, 1.2);
      g.lastT = now;
      this.view.end = end;
      this.draw();
    }
  }

  _up(e) {
    const g = this._gesture;
    clearTimeout(this._lpTimer);
    this._ptrs.delete(e.pointerId);
    if (!g) return;

    if (this._ptrs.size === 0) {
      if (g.mode === 'pending') {
        const now = performance.now();
        const isDouble = now - this._lastTap < 320;
        this._lastTap = now;
        if (isDouble) {
          this.resetView();
        } else {
          const L = this._layout();
          const p = this._pos(e);
          if (this.cross) this.cross = null;
          else if (p.x <= L.x1) this._setCrossFromPoint(p);
          this.draw();
        }
      } else if (g.mode === 'pan') {
        this._inertia(g);
      } else if (g.mode === 'cross') {
        // 光标留着，方便继续看读数
        this.draw();
      }
      this._gesture = null;
      this.view.endPrev = null;
    }
  }

  _inertia(g) {
    let v = clamp(g.vx || 0, -1.2, 1.2);
    if (Math.abs(v) < 0.02) return;
    const step = () => {
      v *= 0.90;
      if (Math.abs(v) < 0.012) { this._anim = 0; return; }
      const before = this.view.end;
      const next = clamp(before + v * 16, Math.min(this.view.count, this.bars.length), this.bars.length);
      this.view.end = next;
      this.draw();
      if (next === before) { this._anim = 0; return; }  // 撞到两端就停，不要空转
      this._anim = requestAnimationFrame(step);
    };
    this._anim = requestAnimationFrame(step);
  }

  _setCrossFromPoint(p) {
    const L = this._layout();
    const { start, bw } = this._visibleRange(L);
    const i = start + (p.x - L.x0) / bw - 0.5;
    this.cross = { i: clamp(Math.round(i), 0, this.bars.length - 1), y: clamp(p.y, L.top, L.top + L.mainH) };
    this.draw();
  }

  _hint() {
    if (this._hintCb) {
      this._hintCb();
      this._hintCb = null;
    }
  }

  /* 供外部设置上下文（时间轴格式化、水印） */
  setContext({ interval, symbolLabel, digits }) {
    this.interval = interval || this.interval;
    this.symbolLabel = symbolLabel || this.symbolLabel;
    this.priceDigits = digits == null ? null : digits;
    this.draw();
  }
}
