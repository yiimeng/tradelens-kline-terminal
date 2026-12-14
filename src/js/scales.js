/* 坐标尺：价格尺（线性/对数）与时间尺（索引制，右侧留白） */

import { clamp } from './util.js';

export class PriceScale {
  constructor() {
    this.min = 0;
    this.max = 1;
    this.top = 0;
    this.height = 1;
    this.auto = true;
    this.log = false;
  }

  setFrame(top, height) {
    this.top = top;
    this.height = Math.max(1, height);
  }

  get span() { return this.max - this.min; }

  fit(min, max, padRatio = 0.12) {
    if (!this.auto) return;
    if (!Number.isFinite(min) || !Number.isFinite(max)) return;
    if (min === max) {
      const d = Math.abs(min) * 0.001 || 0.5;
      min -= d;
      max += d;
    }
    // 脏数据（负价/零价）不该把对数轴拉到接近 0：原来 max*1e-6 会让
    // 0~200 占掉八成屏幕。最多让下限比上限低 3 个数量级。
    if (this.log && min <= 0) min = Math.max(max / 1000, 1e-9);
    if (this.log && min > 0 && max > 0) {
      // 对数刻度必须**按比例**留白：价格跨度大时（比如 1 → 1000），
      // 线性留白 (max-min)*pad 会把 min 减成负数，v2y 的 log 分支随即失效、
      // 静默退回线性 —— 表现是「点了对数但图没变」。
      const lo = Math.log(min);
      const hi = Math.log(max);
      const pad = (hi - lo) * padRatio;
      this.min = Math.exp(lo - pad);
      this.max = Math.exp(hi + pad);
      return;
    }
    const pad = (max - min) * padRatio;
    this.min = min - pad;
    this.max = max + pad;
  }

  v2y(v) {
    const lo = this.min;
    const hi = this.max;
    let t;
    if (this.log && lo > 0 && hi > 0 && v > 0) {
      t = (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo) || 1);
    } else {
      t = (v - lo) / (hi - lo || 1);
    }
    return this.top + (1 - t) * this.height;
  }

  y2v(y) {
    const t = 1 - (y - this.top) / this.height;
    if (this.log && this.min > 0 && this.max > 0) {
      return Math.exp(Math.log(this.min) + t * (Math.log(this.max) - Math.log(this.min)));
    }
    return this.min + t * (this.max - this.min);
  }

  /** 以某个 y 为锚点缩放 */
  zoomAt(y, factor) {
    this.auto = false;
    const anchorVal = this.y2v(y);
    if (this.log && this.min > 0 && anchorVal > 0) {
      // 在 log 空间里缩放：线性公式会让高位/低位被拉伸得不均匀
      const a = Math.log(anchorVal);
      this.min = Math.exp(a + (Math.log(this.min) - a) * factor);
      this.max = Math.exp(a + (Math.log(this.max) - a) * factor);
      return;
    }
    this.min = anchorVal + (this.min - anchorVal) * factor;
    this.max = anchorVal + (this.max - anchorVal) * factor;
  }

  panPixels(dy) {
    this.auto = false;
    if (this.log && this.min > 0 && this.max > 0) {
      // 上下平移等价于整体乘一个比例（对数刻度上「平移一段」= 乘固定倍数）
      const k = Math.exp((dy * (Math.log(this.max) - Math.log(this.min))) / this.height);
      this.min *= k;
      this.max *= k;
      return;
    }
    const per = this.span / this.height;
    this.min += dy * per;
    this.max += dy * per;
  }

  resetAuto() {
    this.auto = true;
  }
}

export class TimeScale {
  constructor() {
    this.barSpacing = 8;
    this.rightOffset = 12;
    this.width = 1;
    this.count = 0;
    this.minSpacing = 1.2;
    this.maxSpacing = 90;
  }

  /** 第 i 根 K 线中心的 x 坐标 */
  x(i) {
    return this.width - (this.rightOffset + (this.count - 1 - i)) * this.barSpacing - this.barSpacing / 2;
  }

  indexAt(x) {
    return (this.count - 1) - ((this.width - this.barSpacing / 2 - x) / this.barSpacing - this.rightOffset);
  }

  /** 可见索引区间（含少量外扩，避免边缘裁切） */
  visibleRange() {
    if (!this.count) return { from: 0, to: -1 };
    const from = clamp(Math.floor(this.indexAt(0)) - 1, 0, this.count - 1);
    const to = clamp(Math.ceil(this.indexAt(this.width)) + 1, 0, this.count - 1);
    return { from, to };
  }

  visibleCount() {
    return Math.ceil(this.width / this.barSpacing) + 2;
  }

  zoomAt(x, factor) {
    const i = this.indexAt(x);
    const next = clamp(this.barSpacing * factor, this.minSpacing, this.maxSpacing);
    if (next === this.barSpacing) return;
    this.barSpacing = next;
    // 保持光标下的索引不动：反解 rightOffset
    this.rightOffset = (this.width - this.barSpacing / 2 - x) / this.barSpacing - (this.count - 1 - i);
    this.clampOffset();
  }

  panPixels(dx) {
    this.rightOffset -= dx / this.barSpacing;
    this.clampOffset();
  }

  clampOffset() {
    const vis = Math.floor(this.width / this.barSpacing);
    // 往回（negative）必须能一直翻到第 0 根，只在左侧留一成的空隙。
    // 原来卡在 -vis*0.5（约半屏），历史就永远只能往回拉半屏 —— 也就是「K 线拉不到更早」。
    const minOffset = Math.floor(vis * 0.1) - Math.max(1, this.count - 1);
    // 往右（未来）最多留半屏：以前是 max(60, count*0.75)，能把整张图拖出视口，
    // 最后一根跑到 x=-4808，画面变成一片空白（看着像「K 线丢了」，只能双击复位）。
    // 半屏刚够把最后一根挪到中间，再往右就没意义了。
    const maxOffset = Math.max(4, Math.floor(vis * 0.5));
    this.rightOffset = clamp(this.rightOffset, minOffset, maxOffset);
  }

  scrollToRealtime() {
    this.rightOffset = Math.max(4, Math.round(110 / this.barSpacing));
  }

  barWidth() {
    return Math.max(1, Math.min(this.barSpacing * 0.72, this.barSpacing - 1));
  }
}
