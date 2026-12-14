// 战场动画：Canvas 2D，上方空方（高价卖压），下方多方（低价买盘）
// y = 战线方向（0 空方基地，H 多方基地），x = 横向排布，右侧留 AX 给价格轴。
const TAU = Math.PI * 2;
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

const COL = {
  blue: { main: '#3b82f6', light: '#93c5fd', dark: '#1e3a8a', armor: '#1d4ed8', glow: [80, 150, 255] },
  red: { main: '#ef4444', light: '#fca5a5', dark: '#7f1d1d', armor: '#b91c1c', glow: [255, 80, 70] },
};

const colOf = (side) => COL[side] || COL.blue;
// 枪口朝向：多方（下方）右上、空方（上方）左下，相差 180° 形成对射。
// 绘制与子弹发射点共用，以后调角度只需动这一处。
const GUN_ANGLE = { blue: -Math.PI / 3, red: 2 * Math.PI / 3 };

/* 调色板工具：把主图的 K 线涨跌色 / 主题底色换算成战场用的一组颜色。
 * blue = 多军（买 / 推涨）→ colors.up；red = 空军（卖 / 推跌）→ colors.down。 */
function parseHex(hex) {
  const h = String(hex || '').replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [parseInt(n.slice(0, 2), 16) || 0, parseInt(n.slice(2, 4), 16) || 0, parseInt(n.slice(4, 6), 16) || 0];
}
const rgbCss = (rgb) => `#${rgb.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('')}`;
const rgbA = (rgb, a) => `rgba(${rgb.map((v) => Math.round(clamp(v, 0, 255))).join(',')},${a})`;
const mixRgb = (rgb, to, k) => rgb.map((v, i) => v + (to[i] - v) * k);
const mkSide = (hex) => {
  const rgb = parseHex(hex);
  return {
    main: rgbCss(rgb),
    light: rgbCss(mixRgb(rgb, [255, 255, 255], 0.42)),
    dark: rgbCss(mixRgb(rgb, [20, 24, 36], 0.45)),
    armor: rgbCss(mixRgb(rgb, [20, 24, 36], 0.2)),
    glow: rgb.map(Math.round),
  };
};

function makeGlow(r, g, b, size = 64) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const x = c.getContext('2d'); const h = size / 2;
  const gr = x.createRadialGradient(h, h, 0, h, h, h);
  gr.addColorStop(0, `rgba(255,255,255,1)`);
  gr.addColorStop(0.18, `rgba(${r},${g},${b},0.9)`);
  gr.addColorStop(0.5, `rgba(${r},${g},${b},0.25)`);
  gr.addColorStop(1, `rgba(${r},${g},${b},0)`);
  x.fillStyle = gr; x.fillRect(0, 0, size, size); return c;
}
function makeCloud() {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64; const x = c.getContext('2d');
  for (let i = 0; i < 14; i++) {
    const cx = rand(40, 216), cy = rand(26, 40), r = rand(14, 30);
    const g = x.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, 'rgba(120,110,170,0.35)'); g.addColorStop(1, 'rgba(120,110,170,0)');
    x.fillStyle = g; x.fillRect(cx - r, cy - r, r * 2, r * 2);
  }
  return c;
}
function makeSmoke(size = 64) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const x = c.getContext('2d'); const h = size / 2;
  const gr = x.createRadialGradient(h, h, 0, h, h, h);
  gr.addColorStop(0, 'rgba(70,70,85,0.55)'); gr.addColorStop(0.6, 'rgba(50,50,65,0.25)'); gr.addColorStop(1, 'rgba(40,40,50,0)');
  x.fillStyle = gr; x.fillRect(0, 0, size, size); return c;
}

export class Battle {
  constructor(canvas) {
    this.cv = canvas; this.ctx = canvas.getContext('2d');
    this.front = 0.5; this.frontTarget = 0.5; this.surge = null; this.surgeT = 0;
    this.soldiers = []; this.bullets = []; this.shells = []; this.parts = []; this.smoke = [];
    this.rings = []; this.texts = []; this.scorch = []; this.streaks = []; this.embers = [];
    this.shake = 0; this.flash = 0; this.flashCol = '255,255,255'; this.t = 0;
    this.pending = { blue: 0, red: 0 }; this.intensity = 0; this.queue = [];
    this.th = { small: 4000, shell: 50000, heavy: 250000, whale: 1e6 }; this.activity = { blue: 0, red: 0 }; this.popAcc = { blue: 0, red: 0 }; this.zoom = 1; this.celebrateT = 0;
    this.sprites = {
      blue: makeGlow(...COL.blue.glow), red: makeGlow(...COL.red.glow),
      fire: makeGlow(255, 160, 50), white: makeGlow(255, 240, 220), smoke: makeSmoke(), cloud: makeCloud(),
    };
    this.resize = this.resize.bind(this);
    window.addEventListener('resize', this.resize);
    if (window.ResizeObserver) new ResizeObserver(this.resize).observe(canvas);
    this.resize();
    this._initWeather();
    for (let i = 0; i < 40; i++) this.embers.push(this._ember(true));
  }

  // ---------- 布局 ----------
  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (!r.width || !r.height) return;
    this.W = r.width; this.H = r.height; this.dpr = dpr;
    this.cv.width = Math.round(r.width * dpr); this.cv.height = Math.round(r.height * dpr);
    const oTop = this.baseTop, oBot = this.baseBottom, oW = this.W0;
    this.AX = 66;                                     // 右侧价格轴留白（容纳实色价签）
    this.laneL = 8; this.laneR = Math.max(80, this.W - this.AX - 8);
    this.baseTop = this.H * 0.055; this.baseBottom = this.H * 0.945;
    if (oTop != null && oBot > oTop) for (const s of this.soldiers) {
      s.y = this.baseTop + (s.y - oTop) / (oBot - oTop) * (this.baseBottom - this.baseTop);
      if (oW) s.x *= this.W / oW;
    }
    this.W0 = this.W;
    this.N = Math.round(clamp(this.W / 16, 22, 70));
    this._rebuildTints();
    this._bg = this._renderBg();
    this._rebuildVignette();
  }
  _rebuildTints() {
    const strip = (c0, c1) => { const c = document.createElement('canvas'); c.width = 1; c.height = 128; const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, 0, 128); g.addColorStop(0, c0); g.addColorStop(1, c1); x.fillStyle = g; x.fillRect(0, 0, 1, 128); return c; };
    const a0 = this.pal && !this.pal.dark ? 0.10 : 0.30;
    this._tintR = strip(rgbA(COL.red.glow, a0), rgbA(COL.red.glow, 0.02));
    this._tintB = strip(rgbA(COL.blue.glow, 0.02), rgbA(COL.blue.glow, a0));
  }
  _rebuildVignette() {
    const c = document.createElement('canvas'); const W = this.W, H = this.H;
    c.width = Math.ceil(W / 2); c.height = Math.ceil(H / 2);
    const x = c.getContext('2d'); x.scale(0.5, 0.5);
    const v = x.createRadialGradient(W / 2, H * 0.5, Math.min(W, H) * 0.4, W / 2, H * 0.5, Math.max(W, H) * 0.8);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    // 浅色主题下黑色暗角会把白底弄脏，换成极淡的边角收束
    v.addColorStop(1, this.pal && !this.pal.dark ? 'rgba(19,23,34,0.06)' : 'rgba(0,0,0,0.5)');
    x.fillStyle = v; x.fillRect(0, 0, W, H);
    this._vig = c;
  }
  /** 主图主题 + K 线涨跌色；切换主题或 cn/us 配色时由父页重新推送 */
  setPalette(p) {
    if (!p || !p.bg) return;
    this.pal = { ...p, dark: String(p.bg).toLowerCase() !== '#ffffff' };
    COL.blue = mkSide(p.up || '#3b82f6');
    COL.red = mkSide(p.down || '#ef4444');
    this.sprites.blue = makeGlow(...COL.blue.glow);
    this.sprites.red = makeGlow(...COL.red.glow);
    if (this.W) { this._rebuildTints(); this._bg = this._renderBg(); this._rebuildVignette(); }
  }
  // 上下布局：横向中心略大、边缘略小（替代原来的纵向透视）
  scaleAt(x) { return 0.82 + 0.18 * (1 - Math.abs(x / (this.W || 1) - 0.5) * 2); }
  /** 战线基准：实时价格线在画布中的 y；无报价时回退画布中心 */
  priceAnchorY() {
    const a = this.axis;
    if (!a || !Number.isFinite(a.last)) return this.H * 0.5;
    const y = this.priceToY(a.last);
    return Number.isFinite(y) ? clamp(y, this.H * 0.12, this.H * 0.88) : this.H * 0.5;
  }
  /** 前线严格围绕实时价格线：战力把战线推向对方一侧，摆幅有界。
   * front=0.5 时战线正好落在价格线上；不做额外平滑，否则报价跳变时战线会
   * 短暂脱离价格线。士兵推进本身有 speed 限制，视觉上仍有拉锯过程。 */
  frontY(x = 0) {
    const anchor = this.priceAnchorY();
    const bias = (this.front - 0.5) * 2;              // -1 空方占优 / +1 多方占优
    // 摆幅收紧到 ±12% 画布高：战线始终贴在价格线附近拉锯，不能跑到半场之外
    const f = clamp(anchor - bias * this.H * 0.12, this.H * 0.10, this.H * 0.90);
    return f + Math.sin(x * 0.045 + this.t * 2.2) * 4 + Math.sin(x * 0.11 - this.t * 3.1) * 2.5;
  }
  /** 父页推来的主图价格轴（同一组 ticks / 同一线性·对数口径） */
  setPriceAxis(d) { this.axis = d || null; }
  priceToY(v) {
    const a = this.axis;
    if (!a || !Number.isFinite(v) || !(a.max > a.min)) return NaN;
    let t;
    if (a.log && a.min > 0 && a.max > 0 && v > 0) t = (Math.log(v) - Math.log(a.min)) / (Math.log(a.max) - Math.log(a.min));
    else t = (v - a.min) / (a.max - a.min);
    return (1 - t) * this.H;
  }

  _renderBg() {
    const { W, H } = this; const c = document.createElement('canvas');
    c.width = Math.round(W * this.dpr); c.height = Math.round(H * this.dpr);
    const x = c.getContext('2d'); x.scale(this.dpr, this.dpr);
    // 画布底色直接用主程序的 theme.bg；只叠极淡的阵营氛围，不再自带夜战深色
    const p = this.pal || {};
    const dark = p.dark !== false;
    x.fillStyle = p.bg || '#0a0d1a'; x.fillRect(0, 0, W, H);
    const ga = dark ? 0.14 : 0.035;
    const rg = x.createRadialGradient(W * 0.3, 0, 0, W * 0.3, 0, H * 0.75);
    rg.addColorStop(0, rgbA(COL.red.glow, ga)); rg.addColorStop(1, rgbA(COL.red.glow, 0));
    x.fillStyle = rg; x.fillRect(0, 0, W, H);
    const bg = x.createRadialGradient(W * 0.3, H, 0, W * 0.3, H, H * 0.75);
    bg.addColorStop(0, rgbA(COL.blue.glow, ga)); bg.addColorStop(1, rgbA(COL.blue.glow, 0));
    x.fillStyle = bg; x.fillRect(0, 0, W, H);
    // 网格用主程序主题色
    x.strokeStyle = p.grid || (dark ? 'rgba(150,170,230,0.06)' : 'rgba(19,23,34,0.06)');
    x.lineWidth = 1;
    for (let i = 1; i < 10; i++) { const px = (W - this.AX) * i / 10; x.beginPath(); x.moveTo(px, 0); x.lineTo(px, H); x.stroke(); }
    for (let i = 1; i < 8; i++) { const py = H * i / 8; x.beginPath(); x.moveTo(0, py); x.lineTo(W - this.AX, py); x.stroke(); }
    return c;
  }

  _initWeather() {
    const W = this.W || 800;
    this.clouds = Array.from({ length: 7 }, () => ({ x: rand(-100, W + 100), y: rand(0.04, 0.26), w: rand(140, 320), h: rand(30, 60), v: rand(4, 12), a: rand(0.18, 0.4) }));
    this.fog = Array.from({ length: 9 }, () => ({ x: rand(-100, W + 100), w: rand(180, 380), h: rand(40, 80), v: rand(-8, 8), a: rand(0.25, 0.5) }));
    this.bolts = [];
  }
  _drawClouds(off) {
    const { ctx, H } = this;
    for (const c of this.clouds) {
      ctx.globalAlpha = c.a;
      ctx.drawImage(this.sprites.cloud, c.x - c.w / 2 - off, c.y * H - c.h / 2, c.w, c.h);
    }
    ctx.globalAlpha = 1;
  }
  _drawLightning() {
    const { ctx } = this;
    for (const b of this.bolts) {
      const k = b.life / b.max;
      ctx.globalCompositeOperation = 'lighter';
      for (const [w, a] of [[6, 0.15], [2, 0.9]]) {
        ctx.strokeStyle = `rgba(${b.col},${a * k})`; ctx.lineWidth = w; ctx.beginPath();
        b.pts.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.stroke();
      }
      ctx.globalCompositeOperation = 'source-over';
    }
  }
  _bolt(side) {
    let x = rand(this.W * 0.15, this.W * 0.85), y = 0; const pts = [[x, y]];
    while (y < this.H * 0.55) { y += rand(10, 26); x += rand(-22, 22); pts.push([x, y]); }
    const col = side === 'red' ? '255,190,180' : '190,215,255';
    this.bolts.push({ pts, life: 0.22, max: 0.22, col });
    this.flash = Math.max(this.flash, 0.18); this.flashCol = col;
  }
  /** 每方近期真实主动成交活跃度（0=无成交，1≈常态，上限 2） */
  setActivity(blue, red) { this.activity.blue = clamp(blue, 0, 2); this.activity.red = clamp(red, 0, 2); }
  setThresholds(th) { Object.assign(this.th, th); }
  reset() {
    this.bullets = []; this.shells = []; this.parts = []; this.texts = []; this.queue = []; this.rings = [];
    this.pending = { blue: 0, red: 0 }; this.front = this.frontTarget = 0.5; this.surge = null;
  }
  // 胜利烟花
  celebrate(side) {
    this.celebrateT = 4; this.celebrateSide = side;
  }
  _firework(side) {
    const x = rand(this.laneL, this.laneR), y = rand(this.H * 0.06, this.H * 0.9);
    const q = colOf(side);
    const c = [q.light, q.main, q.dark, '#fbbf24'];
    this.parts.push({ type: 'glow', spr: side, x, y, vx: 0, vy: 0, life: 0.5, max: 0.5, size: 90, add: true, grow: 1 });
    for (let i = 0; i < 46; i++) {
      const a = (i / 46) * TAU, sp = rand(90, 190);
      this.parts.push({ type: 'spark', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rand(0.8, 1.4), max: 1.4, col: c[i % c.length], w: 2, light: true });
    }
  }

  // ---------- 对外接口 ----------
  setFront(v) { this.frontTarget = clamp(v, 0.04, 0.96); }
  setSurge(side) { this.surge = side; }
  /** side: 'buy'|'sell'; usd: 成交额 */
  fire(side, usd, qty) {
    if (this.queue.length > 300) this.queue.shift();
    this.queue.push({ side: side === 'buy' ? 'blue' : 'red', usd, qty });
  }

  // ---------- 士兵 ----------
  _spawnSoldier(side, atBase = true) {
    const x = rand(this.laneL, this.laneR);
    const base = side === 'blue' ? this.baseBottom : this.baseTop;
    const fy = this.frontY(x);
    const d = Math.pow(Math.random(), 1.7);
    // 向战线（即价格线附近）集结，不再平均铺满整个半场
    const y = atBase ? base + (side === 'blue' ? rand(-14, 6) : rand(-6, 14)) : lerp(fy, base, d * 0.55 + 0.06);
    this.soldiers.push({ side, x, y, d, phase: rand(0, TAU), speed: rand(28, 48), cool: rand(0.3, 2.5), dead: false, dieT: 0, hit: 0, rot: 0 });
  }
  _killNear(side, x, y, r) { // 杀死 side 一方在 (x,y) 半径内的士兵
    let k = 0;
    for (const s of this.soldiers) {
      if (s.dead || s.side !== side) continue;
      const dx = (s.x - x) * 1.6, dy = s.y - y;
      if (dx * dx + dy * dy < r * r) { s.dead = true; s.dieT = 0; s.vx = Math.sign(dx || 1) * rand(30, 90); s.vy = -rand(40, 120); k++; }
    }
    return k;
  }

  // ---------- 弹药 ----------
  _bullet(side, sx, sy, tx, ty, big = false) {
    const dx = tx - sx, dy = ty - sy, d = Math.hypot(dx, dy) || 1, sp = big ? 900 : rand(650, 900);
    this.bullets.push({ side, x: sx, y: sy, vx: dx / d * sp, vy: dy / d * sp, life: d / sp, big });
  }
  _shell(side, usd, kind) {
    const blue = side === 'blue';
    const sx = rand(this.laneL, this.laneR);
    const sy = blue ? this.baseBottom - 18 : this.baseTop + 18;
    const fx = this.frontY(sx);
    // 炮弹越过战线后落在价格线附近，不再一路打到对方基地
    const dir = blue ? -1 : 1;
    const into = Math.pow(Math.random(), 1.6) * this.H * 0.16;
    const ty = clamp(fx + dir * (10 + into), this.baseTop, this.baseBottom);
    const tx = clamp(sx + rand(-this.W * 0.18, this.W * 0.18), this.laneL, this.laneR);
    const T = kind === 'whale' ? 0.9 : rand(0.85, 1.35);
    // h = 横向弧幅度（上下布局里重力方向就是战线方向，弧度改走 x 轴）
    const s = { side, usd, kind, sx, sy, tx, ty, t: 0, T, x: sx, y: sy, h: kind === 'whale' ? 0 : rand(-1, 1) * this.W * 0.12 };
    if (kind === 'whale') { s.sx = rand(this.laneL, this.laneR); s.sy = -40; }
    else this._muzzle(sx, sy, side, kind === 'heavy' ? 1.6 : 1);
    this.shells.push(s);
  }
  _muzzle(x, y, side, k = 1) {
    this.parts.push({ type: 'glow', spr: 'fire', x, y, vx: 0, vy: 0, life: 0.18, max: 0.18, size: 34 * k, add: true });
    for (let i = 0; i < 6 * k; i++) this._smoke(x, y, rand(6, 12) * k, rand(-20, 20), rand(-30, -10));
  }
  _smoke(x, y, size, vx = rand(-12, 12), vy = rand(-26, -8), life = rand(1.4, 2.6)) {
    if (this.smoke.length > 220) this.smoke.shift();
    this.smoke.push({ x, y, vx, vy, size, life, max: life, rot: rand(0, TAU) });
  }
  explode(x, y, side, power, opts = {}) {
    // power: 1(小) ~ 10(巨鲸)
    const enemy = side === 'blue' ? 'red' : 'blue';
    const R = 14 + power * 9;
    const spr = side;
    this.parts.push({ type: 'glow', spr: 'white', x, y, vx: 0, vy: 0, life: 0.25, max: 0.25, size: R * 2.2, add: true });
    this.parts.push({ type: 'glow', spr: 'fire', x, y, vx: 0, vy: 0, life: 0.55, max: 0.55, size: R * 3, add: true, grow: 1.5 });
    this.parts.push({ type: 'glow', spr, x, y, vx: 0, vy: 0, life: 0.8, max: 0.8, size: R * 3.4, add: true, grow: 1.2 });
    const n = Math.min(14 + power * 10, 90);
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU), sp = rand(60, 160) * (0.6 + power * 0.25);
      this.parts.push({ type: 'spark', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rand(0.4, 1.0), max: 1, col: Math.random() < 0.5 ? '#ffd27a' : colOf(side).light, w: rand(1, 2.4) });
    }
    for (let i = 0; i < Math.min(4 + power * 2, 20); i++) {
      const a = rand(0, TAU), sp = rand(80, 220);
      this.parts.push({ type: 'debris', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rand(0.8, 1.6), max: 1.6, s: rand(1.5, 3.5), rot: rand(0, TAU), vr: rand(-10, 10) });
    }
    for (let i = 0; i < Math.min(5 + power * 3, 28); i++) this._smoke(x + rand(-R, R) * 0.6, y - rand(0, R * 0.6), rand(R * 0.5, R * 1.1), rand(-20, 20), rand(-40, -12), rand(1.6, 3.4));
    this.rings.push({ x, y, r: 4, max: R * (opts.whale ? 6 : 2.6), life: opts.whale ? 0.9 : 0.5, t: 0, col: colOf(side).glow });
    if (this.scorch.length > 40) this.scorch.shift();
    this.scorch.push({ x, y, r: R * 0.9, life: 14 });
    this.shake = Math.max(this.shake, Math.min(2 + power * 1.5, 18));
    if (power >= 6) { this.flash = Math.min(0.55, 0.15 + power * 0.04); this.flashCol = side === 'blue' ? '150,190,255' : '255,160,150'; }
    this._killNear(enemy, x, y, R * 1.1);
  }
  _ember(init) {
    return { x: rand(0, this.W || 800), y: init ? rand(0, this.H || 400) : (this.H || 400) + 5, vy: rand(-12, -30), vx: rand(-6, 6), s: rand(0.6, 1.8), a: rand(0.2, 0.7), ph: rand(0, TAU) };
  }

  // ---------- 主循环 ----------
  start() {
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.min((now - last) / 1000, 0.05); last = now;
      if (this.W) { this.update(dt); this.draw(); }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  _processQueue() {
    // 每帧最多处理一定数量，防止切回标签页时爆发
    let budget = 40;
    while (this.queue.length && budget-- > 0) {
      const { side, usd } = this.queue.shift();
      this.intensity = Math.min(this.intensity + Math.log10(usd + 10) * 0.08, 6);
      if (usd >= this.th.whale) {
        this._shell(side, usd, 'whale');
        this.onWhale && this.onWhale(side, usd);
      } else if (usd >= this.th.heavy) this._shell(side, usd, 'heavy');
      else if (usd >= this.th.shell) this._shell(side, usd, 'shell');
      else {
        this.pending[side] += usd;
        if (usd >= this.th.small * 2) this._reinforce(side); // 中等成交 → 增援（确定性）
      }
    }
    // 小额成交 → 前线步枪齐射（节流）
    for (const side of ['blue', 'red']) {
      let shots = 0;
      while (this.pending[side] > this.th.small && shots < 3) {
        this.pending[side] -= this.th.small; shots++;
        this._rifle(side);
      }
      this.pending[side] = Math.min(this.pending[side], 60000);
    }
  }
  _reinforce(side) {
    const alive = this.soldiers.filter(s => !s.dead && s.side === side).length;
    if (alive < this.N * 1.15) this._spawnSoldier(side, true);
  }
  _rifle(side) {
    const cands = this.soldiers.filter(s => !s.dead && s.side === side);
    if (!cands.length) return;
    // 选择靠近前线的士兵
    let best = cands[(Math.random() * cands.length) | 0];
    for (let i = 0; i < 3; i++) {
      const c = cands[(Math.random() * cands.length) | 0];
      if (Math.abs(c.y - this.frontY(c.x)) < Math.abs(best.y - this.frontY(best.x))) best = c;
    }
    this._shoot(best);
  }
  _shoot(s) {
    const sc = this.scaleAt(s.x), blue = s.side === 'blue', dir = blue ? -1 : 1;
    // 与 _drawSoldier 共用 GUN_ANGLE：枪口火光/子弹从枪管末端发出
    const ang = GUN_ANGLE[s.side] || GUN_ANGLE.blue;
    const sx = s.x + (3 + 14 * Math.cos(ang)) * sc;
    const sy = s.y + (-15 + 14 * Math.sin(ang)) * sc;
    const tx = clamp(s.x + rand(-30, 30), this.laneL, this.laneR);
    const ty = this.frontY(tx) + dir * rand(15, 120);
    this._bullet(s.side, sx, sy, tx, ty);
    this.parts.push({ type: 'glow', spr: 'fire', x: sx, y: sy, vx: 0, vy: 0, life: 0.07, max: 0.07, size: 14 * sc, add: true });
    s.recoil = 0.12;
  }

  update(dt) {
    this.t += dt;
    this.front = lerp(this.front, this.frontTarget, 1 - Math.exp(-dt * 1.4));
    this.intensity *= Math.exp(-dt * 0.8);
    this.surgeT = this.surge ? Math.min(this.surgeT + dt * 2, 1) : Math.max(this.surgeT - dt * 1.5, 0);
    if (this.surge) this.lastSurge = this.surge;
    this._processQueue();

    // 兵力目标：随战力变化
    const share = { blue: this.front, red: 1 - this.front };
    for (const side of ['blue', 'red']) {
      const alive = this.soldiers.filter(s => !s.dead && s.side === side);
      const target = Math.round(this.N * (0.3 + 0.9 * share[side]));
      // 兵力向战力目标收敛（固定节奏，不随机）
      this.popAcc[side] += dt;
      if (alive.length < target && this.popAcc[side] >= 0.16) { this.popAcc[side] = 0; this._spawnSoldier(side, this.soldiers.length > 0); }
      if (alive.length > target + 3 && this.popAcc[side] >= 0.5) {
        this.popAcc[side] = 0;
        // 战损：前线士兵阵亡
        let f = alive[0];
        for (const s of alive) if (Math.abs(s.y - this.frontY(s.x)) < Math.abs(f.y - this.frontY(f.x))) f = s;
        f.dead = true; f.dieT = 0; f.vx = rand(-30, 30); f.vy = (side === 'blue' ? 1 : -1) * rand(30, 80);
        this.parts.push({ type: 'glow', spr: side === 'blue' ? 'red' : 'blue', x: f.x, y: f.y - 12, vx: 0, vy: 0, life: 0.2, max: 0.2, size: 26, add: true });
      }
    }

    // 士兵移动 / 射击
    for (const s of this.soldiers) {
      if (s.dead) {
        s.dieT += dt; s.x += (s.vx || 0) * dt * Math.max(0, 1 - s.dieT * 2); s.rot = Math.min(s.dieT * 4, Math.PI / 2) * (s.side === 'blue' ? -1 : 1);
        continue;
      }
      const blue = s.side === 'blue', dir = blue ? -1 : 1;   // 蓝向上、红向下
      const fy = this.frontY(s.x), base = blue ? this.baseBottom : this.baseTop;
      const surging = this.surge === s.side;
      const depth = surging ? s.d * 0.35 : s.d;
      let ty = fy - dir * (12 + depth * Math.abs(fy - base) * 0.55);
      if (surging) ty += dir * 10 * Math.sin(this.t * 3 + s.phase);
      const dy = ty - s.y, sp = s.speed * (surging ? 2.2 : 1) * (Math.abs(dy) > 80 ? 1.6 : 1);
      s.moving = Math.abs(dy) > 3;
      s.y += clamp(dy, -sp * dt, sp * dt);
      s.phase += dt * (s.moving ? 11 : 2.5) * (surging ? 1.4 : 1);
      s.facing = s.moving ? Math.sign(dy) : dir;
      if (s.recoil) s.recoil = Math.max(0, s.recoil - dt);
      const nearFront = Math.abs(s.y - fy) < 60;
      // 待机射击频率 ∝ 该方近 10 秒真实主动成交额；无成交时几乎不开火
      s.cool -= dt * (this.activity[s.side] || 0);
      if (!nearFront && s.cool < 0) s.cool = 0;
      if (nearFront && s.cool <= 0) { this._shoot(s); s.cool = rand(0.9, 1.8); }
    }
    this.soldiers = this.soldiers.filter(s => !s.dead || s.dieT < 2.2);

    // 子弹
    for (const b of this.bullets) {
      b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
      if (b.life <= 0) {
        for (let i = 0; i < 4; i++) this.parts.push({ type: 'spark', x: b.x, y: b.y, vx: rand(-80, 80), vy: rand(-110, -20), life: rand(0.15, 0.35), max: 0.35, col: colOf(b.side).light, w: 1.2 });
        if (Math.random() < 0.06) this._killNear(b.side === 'blue' ? 'red' : 'blue', b.x, b.y + 10, 9);
      }
    }
    this.bullets = this.bullets.filter(b => b.life > 0);
    if (this.bullets.length > 400) this.bullets.splice(0, this.bullets.length - 400);

    // 炮弹
    for (const s of this.shells) {
      s.t += dt; const k = Math.min(s.t / s.T, 1);
      const px = s.x, py = s.y;
      if (s.kind === 'whale') { const e = k * k; s.x = lerp(s.sx, s.tx, e); s.y = lerp(s.sy, s.ty, e); }
      else { s.y = lerp(s.sy, s.ty, k); s.x = lerp(s.sx, s.tx, k) + s.h * 4 * k * (1 - k); }
      s.ang = Math.atan2(s.y - py, s.x - px);
      const trailN = s.kind === 'whale' ? 4 : s.kind === 'heavy' ? 2 : 1;
      for (let i = 0; i < trailN; i++) {
        this.parts.push({ type: 'glow', spr: s.side, x: s.x + rand(-2, 2), y: s.y + rand(-2, 2), vx: rand(-10, 10), vy: rand(-10, 10), life: 0.35, max: 0.35, size: s.kind === 'whale' ? 30 : s.kind === 'heavy' ? 18 : 12, add: true });
        if (s.kind !== 'shell' && Math.random() < 0.6) this._smoke(s.x, s.y, s.kind === 'whale' ? 12 : 7, rand(-8, 8), rand(-8, 4), 1.2);
      }
      if (k >= 1) {
        s.done = true;
        const power = s.kind === 'whale' ? clamp(6 + Math.log10(s.usd / this.th.whale) * 4, 6, 10) : s.kind === 'heavy' ? clamp(3 + Math.log10(s.usd / this.th.heavy) * 3, 3, 5.5) : clamp(1 + Math.log10(s.usd / this.th.shell) * 2, 1, 2.8);
        this.explode(s.x, s.y, s.side, power, { whale: s.kind === 'whale' });
        // 伤害数字
        const lvl = s.kind === 'whale' ? 3 : s.kind === 'heavy' ? 2 : 1;
        this.texts.push({ x: s.x + rand(-10, 10), y: s.y - 24, vx: rand(-14, 14), txt: (lvl === 3 ? '暴击 ' : '-') + fmtUsd(s.usd), side: s.side, life: 1.4 + lvl * 0.3, max: 1.4 + lvl * 0.3, lvl });
        if (s.kind === 'whale') { this.zoom = 1.07; this.shake = Math.max(this.shake, 22); }
      }
    }
    this.shells = this.shells.filter(s => !s.done);

    // 前线火花（交战激烈程度）
    const rate = this.intensity * 14; // 只由真实成交强度驱动
    if (Math.random() < rate * dt) {
      const x = rand(this.laneL, this.laneR), y = this.frontY(x);
      for (let i = 0; i < 3; i++) this.parts.push({ type: 'spark', x: x + rand(-20, 20), y, vx: rand(-90, 90), vy: rand(-140, -30), life: rand(0.3, 0.6), max: 0.6, col: Math.random() < 0.5 ? COL.blue.light : COL.red.light, w: 1.4 });
      if (Math.random() < 0.3) this._smoke(x, y - 10, rand(8, 16));
    }

    // 粒子
    for (const p of this.parts) {
      p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.type === 'spark' || p.type === 'debris') { p.vy += 320 * dt; p.vx *= 0.985; }
      if (p.type === 'debris') { p.rot += p.vr * dt; if (p.y > this.H) p.life = 0; }
    }
    this.parts = this.parts.filter(p => p.life > 0);
    if (this.parts.length > 1400) this.parts.splice(0, this.parts.length - 1400);
    for (const s of this.smoke) { s.life -= dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.99; s.size += dt * 10; }
    this.smoke = this.smoke.filter(s => s.life > 0);
    for (const r of this.rings) r.t += dt;
    this.rings = this.rings.filter(r => r.t < r.life);
    for (const t of this.texts) { t.life -= dt; t.y -= dt * (22 + t.lvl * 6); t.x += (t.vx || 0) * dt; }
    for (const c of this.clouds) { c.x += c.v * dt; if (c.x - c.w / 2 > this.W + 120) c.x = -c.w / 2 - 120; }
    for (const f of this.fog) { f.x += f.v * dt; if (f.x > this.W + 250) f.x = -250; if (f.x < -250) f.x = this.W + 250; }
    for (const b of this.bolts) b.life -= dt;
    this.bolts = this.bolts.filter(b => b.life > 0);
    if (this.surgeT > 0.5 && Math.random() < dt * 0.35) this._bolt(this.lastSurge);
    if (this.celebrateT > 0) { this.celebrateT -= dt; if (Math.random() < dt * 4) this._firework(this.celebrateSide); }
    this.zoom = 1 + (this.zoom - 1) * Math.exp(-dt * 4);
    this.texts = this.texts.filter(t => t.life > 0);
    for (const s of this.scorch) s.life -= dt;
    this.scorch = this.scorch.filter(s => s.life > 0);
    for (const e of this.embers) { e.x += (e.vx + Math.sin(this.t + e.ph) * 6) * dt; e.y += e.vy * dt; if (e.y < -5) Object.assign(e, this._ember(false)); }

    // 冲锋速度线
    if (this.surgeT > 0.2 && Math.random() < dt * 30 * this.surgeT) {
      const side = this.lastSurge || this.surge || 'blue', dir = side === 'blue' ? -1 : 1;
      this.streaks.push({ x: rand(this.laneL, this.laneR), y: dir > 0 ? -100 : this.H + 100, v: dir * rand(700, 1200), len: rand(40, 120), side, life: 1.2 });
    }
    for (const s of this.streaks) { s.y += s.v * dt; s.life -= dt; }
    this.streaks = this.streaks.filter(s => s.life > 0);

    this.shake *= Math.exp(-dt * 7); this.flash *= Math.exp(-dt * 5);
  }

  // ---------- 绘制 ----------
  draw() {
    const { ctx, W, H, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sx = (Math.random() - 0.5) * this.shake, sy = (Math.random() - 0.5) * this.shake;
    ctx.save(); ctx.translate(sx, sy);
    if (this.zoom > 1.001) { ctx.translate(W / 2, H / 2); ctx.scale(this.zoom, this.zoom); ctx.translate(-W / 2, -H / 2); }
    ctx.drawImage(this._bg, -6, -6, W + 12, H + 12);
    const cam = (this.front - 0.5) * 60;
    this._drawClouds(cam * 0.15);
    this._drawLightning();
    // 前线雾带
    for (const f of this.fog) {
      ctx.globalAlpha = f.a;
      ctx.drawImage(this.sprites.smoke, f.x - f.w / 2 - cam * 0.6, this.frontY(f.x) - f.h * 0.45, f.w, f.h);
    }
    ctx.globalAlpha = 1;

    // 领地色调：上红下蓝，以前线为界
    const fy = this.frontY((this.laneL + this.laneR) / 2);
    ctx.drawImage(this._tintR, 0, 0, W - this.AX, fy);
    ctx.drawImage(this._tintB, 0, fy, W - this.AX, H - fy);

    // 弹坑
    for (const s of this.scorch) {
      const a = Math.min(1, s.life / 4) * 0.55;
      ctx.fillStyle = this.pal && !this.pal.dark ? `rgba(19,23,34,${a * 0.35})` : `rgba(0,0,0,${a})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y + 2, s.r, s.r * 0.32, 0, 0, TAU); ctx.fill();
    }

    this._drawBase('blue'); this._drawBase('red');
    this._drawFrontLine();

    // 士兵按 y 排序（上方先画，下方后画）
    this.soldiers.sort((a, b) => a.y - b.y);
    for (const s of this.soldiers) this._drawSoldier(s);

    // 烟雾
    for (const s of this.smoke) {
      const a = Math.min(1, s.life / s.max * 1.4) * 0.8;
      ctx.globalAlpha = a; ctx.drawImage(this.sprites.smoke, s.x - s.size, s.y - s.size, s.size * 2, s.size * 2);
    }
    ctx.globalAlpha = 1;

    // 发光层：浅色底上 lighter 会把颜色全部洗白，改回 source-over
    ctx.globalCompositeOperation = this.pal && !this.pal.dark ? 'source-over' : 'lighter';
    for (const b of this.bullets) {
      const len = 0.03;
      ctx.strokeStyle = rgbA(colOf(b.side).glow, 0.95);
      ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - b.vx * len, b.y - b.vy * len); ctx.stroke();
      ctx.drawImage((this.sprites[b.side] || this.sprites.blue), b.x - 6, b.y - 6, 12, 12);
    }
    for (const p of this.parts) {
      const k = clamp(p.life / p.max, 0, 1);
      if (p.type === 'glow') {
        const sz = p.size * (p.grow ? 1 + (1 - k) * p.grow : 1);
        ctx.globalAlpha = k; ctx.drawImage((this.sprites[p.spr] || this.sprites.white), p.x - sz / 2, p.y - sz / 2, sz, sz);
      } else if (p.type === 'spark') {
        ctx.globalAlpha = k; ctx.strokeStyle = p.col; ctx.lineWidth = p.w;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.vx * 0.03, p.y - p.vy * 0.03); ctx.stroke();
      }
    }
    for (const s of this.shells) {
      const big = s.kind === 'whale' ? 3 : s.kind === 'heavy' ? 2 : 1.3;
      ctx.globalAlpha = 1;
      ctx.drawImage(this.sprites.white, s.x - 8 * big, s.y - 8 * big, 16 * big, 16 * big);
      ctx.drawImage((this.sprites[s.side] || this.sprites.blue), s.x - 16 * big, s.y - 16 * big, 32 * big, 32 * big);
    }
    for (const r of this.rings) {
      const k = r.t / r.life, rad = lerp(r.r, r.max, 1 - Math.pow(1 - k, 3));
      ctx.globalAlpha = (1 - k) * 0.8; ctx.strokeStyle = `rgb(${r.col.join(',')})`; ctx.lineWidth = 3 * (1 - k) + 1;
      ctx.beginPath(); ctx.ellipse(r.x, r.y, rad, rad * 0.4, 0, 0, TAU); ctx.stroke();
    }
    // 速度线（纵向冲锋）
    for (const s of this.streaks) {
      const c = colOf(s.side).glow;
      const gr = ctx.createLinearGradient(0, s.y, 0, s.y - Math.sign(s.v) * s.len);
      gr.addColorStop(0, `rgba(${c.join(',')},${0.55 * this.surgeT})`); gr.addColorStop(1, `rgba(${c.join(',')},0)`);
      ctx.globalAlpha = 1; ctx.strokeStyle = gr; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x, s.y - Math.sign(s.v) * s.len); ctx.stroke();
    }
    // 余烬：上方红、下方蓝
    for (const e of this.embers) {
      ctx.globalAlpha = e.a * (0.6 + 0.4 * Math.sin(this.t * 3 + e.ph));
      ctx.fillStyle = e.y < fy ? COL.red.light : COL.blue.light; ctx.fillRect(e.x, e.y, e.s, e.s);
    }
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    // 碎片
    ctx.fillStyle = this.pal && !this.pal.dark ? 'rgba(19,23,34,0.45)' : '#2a2a35';
    for (const p of this.parts) if (p.type === 'debris') {
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.fillRect(-p.s, -p.s / 2, p.s * 2, p.s); ctx.restore();
    }
    // 飘字
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const t of this.texts) {
      const k = t.life / t.max;
      const age = t.max - t.life, pop = age < 0.18 ? 0.6 + (age / 0.18) * 0.7 : age < 0.3 ? 1.3 - (age - 0.18) / 0.12 * 0.3 : 1;
      ctx.globalAlpha = Math.min(1, k * 2.5);
      const fs = [0, 13, 17, 26][t.lvl || 1] * pop;
      ctx.font = `900 ${fs}px "JetBrains Mono", monospace`;
      const light = this.pal && !this.pal.dark;
      ctx.lineWidth = 4;
      ctx.strokeStyle = light ? 'rgba(255,255,255,0.9)' : 'rgba(0,0,0,0.8)'; ctx.strokeText(t.txt, t.x, t.y);
      ctx.fillStyle = t.lvl === 3 ? '#b45309' : light ? colOf(t.side).dark : colOf(t.side).light;
      ctx.fillText(t.txt, t.x, t.y);
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    // 冲锋氛围 & 闪光
    if (this.surgeT > 0) {
      const c = COL[this.lastSurge || 'blue'].glow, pulse = 0.5 + 0.5 * Math.sin(this.t * 6);
      const vg = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.max(W, H) * 0.75);
      vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, `rgba(${c.join(',')},${(0.22 + 0.12 * pulse) * this.surgeT})`);
      ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
    }
    if (this.flash > 0.01) { ctx.fillStyle = `rgba(${this.flashCol},${this.flash})`; ctx.fillRect(0, 0, W, H); }
    // 暗角
    ctx.drawImage(this._vig, 0, 0, W, H);
    // 价格刻度与实时价格线都是标注层：不受抖动 / zoom / 粒子影响，始终正向绘制
    this._drawPriceAxis();
    this._drawLivePriceLine();
  }

  /** 价格轴：刻度值直接来自主图 _priceTicks，线性/对数口径与 scale.v2y 一致 */
  _drawPriceAxis() {
    const { ctx, W, H } = this; const a = this.axis;
    if (!a || !Array.isArray(a.ticks) || !a.ticks.length) return;
    const p = this.pal || {}, dark = p.dark !== false;
    const ax = W - this.AX;
    ctx.save();
    ctx.fillStyle = p.bg || (dark ? '#0b1020' : '#ffffff'); ctx.fillRect(ax, 0, this.AX, H);
    ctx.strokeStyle = p.border || 'rgba(150,170,230,0.2)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ax + 0.5, 0); ctx.lineTo(ax + 0.5, H); ctx.stroke();
    const dp = Math.max(0, Math.min(8, a.digits | 0));
    const fmt = (v) => v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
    ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    let prev = -100;
    for (const v of a.ticks) {
      const y = this.priceToY(v);
      if (!Number.isFinite(y) || y < -2 || y > H + 2) continue;
      ctx.strokeStyle = p.grid || 'rgba(150,170,230,0.13)'; ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(ax, y); ctx.stroke(); ctx.setLineDash([]);
      if (Math.abs(y - prev) >= 13) {
        ctx.fillStyle = p.axisText || 'rgba(214,222,240,0.82)'; ctx.fillText(fmt(v), ax + 6, y);
        prev = y;
      }
    }
    // 轴上只留一枚涨跌色三角标记；整条实时价格线交给 _drawLivePriceLine
    if (Number.isFinite(a.last)) {
      const y = this.priceToY(a.last);
      if (Number.isFinite(y) && y >= 0 && y <= H) {
        ctx.fillStyle = rgbCss(parseHex(a.rising === false ? p.down : p.up));
        ctx.beginPath(); ctx.moveTo(ax, y - 5); ctx.lineTo(ax + 6, y); ctx.lineTo(ax, y + 5); ctx.closePath(); ctx.fill();
      }
    }
    ctx.restore();
  }

  /** 实时价格线：与主图 _drawLivePrice 同口径（[2,2] 虚线 + 实色涨跌价签） */
  _drawLivePriceLine() {
    const a = this.axis, p = this.pal;
    if (!a || !p || !Number.isFinite(a.last)) return;
    const y = this.priceToY(a.last);
    // 价位被缩放/平移挤出画布就不画，硬贴边界会和真实价格对不上
    if (!Number.isFinite(y) || y < 8 || y > this.H - 8) return;
    const { ctx, W } = this;
    const col = parseHex(a.rising === false ? p.down : p.up);
    const ax = W - this.AX;
    const dp = Math.max(0, Math.min(8, a.digits | 0));
    const label = a.last.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
    ctx.save();
    // 交战带：以实时价格线为中心，上方偏空军色、下方偏多军色，标出双方拉锯的区域
    const band = 42;
    const grad = ctx.createLinearGradient(0, y - band, 0, y + band);
    const fade = p.dark ? 0.11 : 0.065;
    grad.addColorStop(0, rgbA(parseHex(p.down), fade));
    grad.addColorStop(0.5, rgbA(col, 0.02));
    grad.addColorStop(1, rgbA(parseHex(p.up), fade));
    ctx.fillStyle = grad; ctx.fillRect(0, y - band, ax, band * 2);
    ctx.strokeStyle = rgbA(col, p.dark ? 0.30 : 0.22);
    ctx.lineWidth = 1; ctx.setLineDash([2, 2]);
    ctx.beginPath(); ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(ax, Math.round(y) + 0.5); ctx.stroke();
    ctx.setLineDash([]);
    // 价签：先用主题底色盖住这一行刻度，再叠实色，避免两个数字糊在一起
    ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
    const tw = Math.min(this.AX - 4, ctx.measureText(label).width + 10);
    ctx.fillStyle = p.bg; ctx.fillRect(ax + 1, y - 9, this.AX - 2, 18);
    ctx.fillStyle = rgbCss(col); ctx.fillRect(ax + 2, y - 8, tw, 16);
    ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(label, ax + 6, y);
    ctx.restore();
  }

  _drawFrontLine() {
    const { ctx } = this; const l = 0, r = this.W - this.AX;
    const pts = [];
    for (let x = l; x <= r; x += 6) pts.push([x, this.frontY(x)]);
    const y0 = this.frontY((l + r) / 2);
    ctx.globalCompositeOperation = this.pal && !this.pal.dark ? 'source-over' : 'lighter';
    const passes = [[20, 0.09], [5, 0.45], [1.5, 0.9]];
    const light = !!(this.pal && !this.pal.dark);
    for (const [w, a] of passes) {
      const g = ctx.createLinearGradient(0, y0 - 20, 0, y0 + 20);
      g.addColorStop(0, rgbA(COL.red.glow, a));
      g.addColorStop(0.5, light ? rgbA(parseHex(this.pal.text || '#131722'), a) : `rgba(255,255,255,${a})`);
      g.addColorStop(1, rgbA(COL.blue.glow, a));
      ctx.strokeStyle = g; ctx.lineWidth = w; ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
    const cx = (l + r) / 2;
    ctx.globalAlpha = 0.5 + this.intensity * 0.05;
    ctx.drawImage(this.sprites.white, cx - 90, y0 - 50, 180, 100);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  }

  _drawBase(side) {
    const { ctx, W, H } = this; const blue = side === 'blue';
    const c = colOf(side); const r = W - this.AX;
    const by = blue ? this.baseBottom : this.baseTop;
    const h = clamp(H * 0.05, 14, 26);
    const y0 = blue ? by : by - h;
    // 阵地光晕
    ctx.globalCompositeOperation = this.pal && !this.pal.dark ? 'source-over' : 'lighter';
    ctx.globalAlpha = this.pal && !this.pal.dark ? 0.3 : 0.5;
    ctx.drawImage(this.sprites[side], 0, y0 - h, r, h * 3);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    // 横向城墙
    const g = ctx.createLinearGradient(0, y0, 0, y0 + h);
    const wall = this.pal && !this.pal.dark
      ? rgbA(parseHex(this.pal.text || '#131722'), 0.22) : '#0b1020';
    g.addColorStop(blue ? 1 : 0, wall); g.addColorStop(blue ? 0 : 1, c.dark);
    ctx.fillStyle = g; ctx.fillRect(0, y0, r, h);
    ctx.fillStyle = c.main; ctx.globalAlpha = 0.85;
    const n = Math.max(6, Math.round(r / 34));
    for (let i = 0; i < n; i++) ctx.fillRect(i * r / n + 4, blue ? y0 - 5 : y0 + h - 3, r / n - 10, 5);
    ctx.globalAlpha = 1;
    // 「多 / 空」文字只保留 DOM HUD 一层（.hud-l / .hud-r），
    // 这里曾另画一枚色块旗帜，与 HUD 重复成两层，已移除。城墙色带保留。
  }

  _drawSoldier(s) {
    const { ctx } = this; const c = colOf(s.side); const sc = this.scaleAt(s.x);
    const fade = s.dead ? clamp(1 - (s.dieT - 1.2), 0, 1) : 1;
    if (fade <= 0) return;
    ctx.save(); ctx.globalAlpha = fade;
    ctx.translate(s.x, s.y);
    // 阴影
    ctx.fillStyle = this.pal && !this.pal.dark ? 'rgba(19,23,34,0.2)' : 'rgba(0,0,0,0.45)';
    ctx.beginPath(); ctx.ellipse(0, 0, 8 * sc, 2.6 * sc, 0, 0, TAU); ctx.fill();
    // 双方都正立：阵营只由颜色与上/下阵地位置区分。
    // 不要对空方做纵向翻转（会变成头朝下倒立）；朝向交给枪口表达。
    ctx.scale(sc, sc);
    if (s.dead) ctx.rotate(-Math.abs(s.rot));
    const walk = s.moving && !s.dead ? Math.sin(s.phase) : 0;
    const bob = s.dead ? 0 : (s.moving ? Math.abs(Math.cos(s.phase)) * 1.5 : Math.sin(s.phase) * 0.5);
    const rc = s.recoil ? s.recoil * 12 : 0;
    ctx.translate(0, -bob);
    // 腿
    ctx.strokeStyle = '#0f1424'; ctx.lineWidth = 3; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, -9); ctx.lineTo(walk * 5, 0); ctx.moveTo(0, -9); ctx.lineTo(-walk * 5, 0); ctx.stroke();
    // 身体（铠甲）
    ctx.fillStyle = c.armor; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(-4.5, -20, 9, 12, 3) : ctx.rect(-4.5, -20, 9, 12); ctx.fill();
    ctx.fillStyle = c.light; ctx.globalAlpha = fade * 0.6; ctx.fillRect(1.5, -19, 2, 10); ctx.globalAlpha = fade;
    // 枪口斜指对方：多方（下方）右上、空方（上方）左下，方向正好相反形成对射。
    // 只旋转枪械，不动小人本体，双方仍都正立；枪管明显伸出身体，
    // 纯竖直时会紧贴在身侧像一根柱子，看不出朝向。角度与 _shoot 共用 GUN_ANGLE。
    const ang = GUN_ANGLE[s.side] || GUN_ANGLE.blue;
    const muzzle = 14 - rc * 0.3;
    ctx.save();
    ctx.translate(3, -15);
    ctx.rotate(ang);
    // 浅色底上原来的 #cbd5e1 几乎看不见，按主题换对比色
    const gun = this.pal && !this.pal.dark ? 'rgba(19,23,34,0.62)' : '#cbd5e1';
    ctx.strokeStyle = gun; ctx.fillStyle = gun;
    ctx.lineWidth = 2.1; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(muzzle, 0); ctx.stroke();
    // 枪口端点：方向一眼可辨
    ctx.beginPath(); ctx.arc(muzzle, 0, 1.6, 0, TAU); ctx.fill();
    ctx.restore();
    // 头盔
    ctx.fillStyle = '#f1d3b3'; ctx.beginPath(); ctx.arc(0, -24, 3.6, 0, TAU); ctx.fill();
    ctx.fillStyle = c.main; ctx.beginPath(); ctx.arc(0, -25, 4.4, Math.PI, TAU); ctx.fill();
    ctx.fillRect(-4.4, -25.5, 9.6, 1.6);
    // 护目镜发光
    ctx.fillStyle = c.light; ctx.fillRect(1.2, -24.5, 3, 1.4);
    ctx.restore();
    if (this.surge === s.side && !s.dead) {
      ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = 0.45 * this.surgeT;
      ctx.drawImage(this.sprites[s.side], s.x - 14 * sc, s.y - 30 * sc, 28 * sc, 36 * sc);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
  }
}

export function fmtUsd(v) {
  if (v >= 1e8) return '$' + (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return '$' + (+(v / 1e4).toFixed(v >= 1e6 ? 0 : 1)) + '万';
  return '$' + Math.round(v).toLocaleString();
}
