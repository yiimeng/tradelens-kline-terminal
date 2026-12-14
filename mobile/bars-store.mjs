/* TradeLens Mobile 服务端 K 线落库：纯逻辑层
 *
 * 单独成文件（不塞进 server.mjs）有两个理由：
 *   1. server.mjs 一 import 就会 listen，单测没法直接引用；
 *   2. 合并 / 缺口 / 字段序这些口径必须能被 node test/unit-*.mjs 覆盖。
 *
 * 紧凑行统一为 [t(秒), o, h, l, c, v, q]，和 feed.js 的对象格式一一对应。
 * 不引入任何 npm 依赖，只用 node 内置 fs/path。
 */

import fs from 'node:fs';
import path from 'node:path';

export const TWO_YEARS = 2 * 365 * 86400;
export const PAGE_LIMIT = 1000;
export const MAX_PAGES = 24;
export const MAX_BARS = 20000;

/** 起步只做日线与小时线：加密用 1h，东财系用 60m，两个 id 都收 */
const IV = {
  '1d': { step: 86400, bn: '1d', klt: 101 },
  '1h': { step: 3600, bn: '1h', klt: 60 },
  '60m': { step: 3600, bn: '1h', klt: 60 },
};

export function intervalInfo(iv) {
  return IV[String(iv || '')] || null;
}

/** 只接受受控的标的 id，避免把任意字符串拼进上游 URL（SSRF） */
export function parseSymbolId(id) {
  const s = String(id || '');
  let m = /^crypto:([A-Z0-9]{2,20}USDT)$/.exec(s);
  if (m) return { kind: 'crypto', sym: m[1] };
  m = /^em:(\d{1,3})\.([A-Za-z0-9]{1,12})$/.exec(s);
  if (m) {
    const market = Number(m[1]);
    // 119.* / 133.* 是东财外汇，fqt 必须固定 0（见项目口径）
    return { kind: 'eastmoney', secid: `${market}.${m[2]}`, fqt: (market === 119 || market === 133) ? 0 : 1 };
  }
  return null;
}

/** 上游 URL：域名固定写死，只有受控参数参与拼接 */
export function upstreamUrl(sym, iv, { startTimeMs = 0, endYmd = '20500101', limit = PAGE_LIMIT } = {}) {
  const info = intervalInfo(iv);
  if (!sym || !info) return null;
  const n = Math.max(1, Math.min(PAGE_LIMIT, Math.floor(limit)));
  if (sym.kind === 'crypto') {
    const tail = startTimeMs ? `&startTime=${Math.floor(startTimeMs)}` : '';
    return 'https://data-api.binance.vision/api/v3/klines'
      + `?symbol=${encodeURIComponent(sym.sym)}&interval=${info.bn}&limit=${n}${tail}`;
  }
  return 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${encodeURIComponent(sym.secid)}`
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57'
    + `&klt=${info.klt}&fqt=${sym.fqt}&end=${endYmd}&lmt=${n}`;
}

const validRow = (b) => Array.isArray(b) && b.length >= 7
  && Number.isFinite(b[0]) && b[0] > 0 && Number.isFinite(b[4]);

/** 币安 klines 行： [openTime, o, h, l, c, v, closeTime, quoteVol, ...] */
export function parseBinanceRows(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const b = [Math.floor(Number(r[0]) / 1000), +r[1], +r[2], +r[3], +r[4], +r[5], +r[7]];
    if (validRow(b)) out.push(b);
  }
  return out;
}

/** 东财是北京时间字符串，减 8 小时落回 UTC 秒（与 mobile/js/feed.js 一致） */
export function emTimeToSec(s) {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return NaN;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0) / 1000 - 8 * 3600);
}

/** 东财 klines 行：时间,开,收,高,低,量,额 —— 注意「收」在第 3 位，和币安不同 */
export function parseEastmoneyRows(lines) {
  const out = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const p = String(line).split(',');
    const b = [emTimeToSec(p[0]), +p[1], +p[3], +p[4], +p[2], +p[5], +p[6]];
    if (validRow(b)) out.push(b);
  }
  return out;
}

/** 按时间戳合并，新数据覆盖旧数据（收盘后的修正值以新为准），保留最近 MAX_BARS 根 */
export function mergeCompact(existing, fresh) {
  const map = new Map();
  for (const b of Array.isArray(existing) ? existing : []) if (validRow(b)) map.set(b[0], b);
  for (const b of Array.isArray(fresh) ? fresh : []) if (validRow(b)) map.set(b[0], b);
  return [...map.values()].sort((a, b) => a[0] - b[0]).slice(-MAX_BARS);
}

/** 缺口：相邻两根间隔超过 step * tolerance。股票日线要放大容差，否则周末/春节全是假缺口 */
export function findGaps(bars, step, tolerance = 1.5) {
  const gaps = [];
  const arr = Array.isArray(bars) ? bars : [];
  for (let i = 1; i < arr.length; i += 1) {
    if (arr[i][0] - arr[i - 1][0] > step * tolerance) gaps.push([arr[i - 1][0], arr[i][0]]);
  }
  return gaps;
}

/** 文件名：把 id 里的冒号/点号洗掉 */
export function encodeKey(symbol, interval) {
  return Buffer.from(`${symbol}|${interval}`, 'utf8').toString('base64url');
}

/** 北京时间日期往前一天，给东财日线翻页用 */
export function ymdBefore(t) {
  const d = new Date((t + 8 * 3600) * 1000);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * 文件落库：探测到目录不可写就整体退化（返回 available=false），
 * 绝不因为磁盘问题让 /api/bars 变成 500 —— 客户端要能无缝回落到纯代理。
 */
export function createStore(dir, { forceOff = false } = {}) {
  let available = false;
  try {
    if (forceOff || process.env.TL_PERSIST === '0') throw new Error('disabled');
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.probe');
    fs.writeFileSync(probe, 'ok');
    available = fs.readFileSync(probe, 'utf8') === 'ok';
    fs.unlinkSync(probe);
  } catch {
    available = false;
  }
  const mem = new Map();
  const fileOf = (key) => path.join(dir, `${key}.json`);

  return {
    get available() { return available; },
    get dir() { return dir; },
    read(key) {
      if (!available) return null;
      try {
        const st = fs.statSync(fileOf(key));
        const hit = mem.get(key);
        if (hit && hit.mtime === st.mtimeMs) return hit.data;
        const data = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
        mem.set(key, { mtime: st.mtimeMs, data });
        return data;
      } catch {
        return null;
      }
    },
    /** 原子写：先写 .tmp 再 rename，避免进程重启时读到半截 JSON */
    write(key, data) {
      if (!available) return false;
      try {
        const f = fileOf(key);
        const tmp = `${f}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, f);
        mem.delete(key);
        return true;
      } catch {
        return false;
      }
    },
    stats() {
      if (!available) return { keys: 0, bytes: 0 };
      try {
        const files = fs.readdirSync(dir).filter((x) => x.endsWith('.json'));
        return { keys: files.length, bytes: files.reduce((n, x) => n + fs.statSync(path.join(dir, x)).size, 0) };
      } catch {
        return { keys: 0, bytes: 0 };
      }
    },
  };
}
