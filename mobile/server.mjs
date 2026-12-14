/* TradeLens Mobile 服务端
 *
 * 三件事：
 *   1. 静态文件（本目录）
 *   2. /api/proxy?u=<encoded> 转发行情请求（无状态，白名单域名）
 *   3. /api/bars 长历史 K 线落库（有可写磁盘才启用）
 *
 * 代理只允许白名单域名，避免变成任意 URL 的开放转发器。
 *
 * 落库按「磁盘可能不持久」设计：启动时探测可写目录，写不进去就整体退化成
 * 单次上游转发（persist:false），客户端不需要为不同部署形态写两套代码。
 * 起步范围：日线 / 小时线 + 近 2 年；东财分钟线受上游限制只能拿最近约 125 根，
 * 响应里用 truncated 如实标注，不假装拿到了 2 年。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TWO_YEARS, PAGE_LIMIT, MAX_PAGES, MAX_BARS,
  intervalInfo, parseSymbolId, upstreamUrl,
  parseBinanceRows, parseEastmoneyRows,
  mergeCompact, findGaps, encodeKey, ymdBefore, createStore,
} from './bars-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.TL_DATA_DIR || path.join(ROOT, '.bars');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const ALLOW_HOSTS = new Set([
  'data-api.binance.vision',
  'api.binance.com',
  'api1.binance.com',
  'api2.binance.com',
  'api3.binance.com',
  'api.gateio.ws',
  'www.okx.com',
  'aws.okx.com',
  'push2his.eastmoney.com',
  'push2.eastmoney.com',
  'push2delay.eastmoney.com',
  'searchapi.eastmoney.com',
  'hq.sinajs.cn',
  'vip.stock.finance.sina.com.cn',
  'qt.gtimg.cn',
]);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

const store = createStore(DATA_DIR);
/** 同一个 symbol:interval 的回填互不重叠，避免并发请求把上游打限流 */
const inflight = new Map();

/* ------------------------------------------------------------ 工具 */

function sendJSON(res, status, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(JSON.stringify(body));
}

async function fetchUpstream(url, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const host = new URL(url).hostname;
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'manual',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json,text/plain,*/*',
        Referer: host.includes('eastmoney') ? 'https://quote.eastmoney.com/' : 'https://www.binance.com/',
      },
    });
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseUpstream(sym, json) {
  return sym.kind === 'crypto'
    ? parseBinanceRows(json)
    : parseEastmoneyRows(json && json.data && json.data.klines);
}

/** 首次回填：从近 2 年的起点一路翻到最新 */
async function backfill(sym, interval, info, startSec) {
  let rows = [];
  if (sym.kind === 'crypto') {
    let cursor = startSec * 1000;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = upstreamUrl(sym, interval, { startTimeMs: cursor, limit: PAGE_LIMIT });
      const chunk = parseUpstream(sym, await fetchUpstream(url));
      if (!chunk.length) break;
      rows = rows.concat(chunk);
      const lastMs = chunk[chunk.length - 1][0] * 1000;
      if (chunk.length < PAGE_LIMIT || lastMs >= Date.now()) break;
      if (lastMs + 1 <= cursor) break;      // 上游没前进，别死循环
      cursor = lastMs + 1;
    }
  } else {
    // 东财分钟线的 end 参数无效（klt=60 实测只回最近 125 根），只有日线能往前翻
    let endYmd = '20500101';
    const pages = info.klt === 101 ? 3 : 1;
    for (let page = 0; page < pages; page += 1) {
      const url = upstreamUrl(sym, interval, { endYmd, limit: PAGE_LIMIT });
      const chunk = parseUpstream(sym, await fetchUpstream(url));
      if (!chunk.length) break;
      rows = rows.concat(chunk);
      const first = chunk[0][0];
      if (first <= startSec || chunk.length < PAGE_LIMIT) break;
      endYmd = ymdBefore(first);
    }
  }
  return mergeCompact([], rows).filter((b) => b[0] >= startSec - 86400);
}

/** 增量：只补最后一根之后的新数据，不动历史 */
async function refreshTail(sym, interval, doc) {
  const last = doc.bars[doc.bars.length - 1][0];
  const url = sym.kind === 'crypto'
    // 包含最后一根，让当前未收盘 K 线也能被刷新；+1 会把它永久排除。
    ? upstreamUrl(sym, interval, { startTimeMs: last * 1000, limit: PAGE_LIMIT })
    : upstreamUrl(sym, interval, { endYmd: '20500101', limit: PAGE_LIMIT });
  return parseUpstream(sym, await fetchUpstream(url));
}

function buildDoc(symbol, interval, info, sym, bars, startSec) {
  // 股票跨周末/长假天然会隔几天，缺口容差要放大，否则全是假缺口
  const tolerance = sym.kind === 'crypto' ? 1.5 : 10;
  return {
    v: 1,
    symbol, interval, step: info.step,
    updated: Math.floor(Date.now() / 1000),
    truncated: bars.length > 0 && bars[0][0] > startSec + 7 * 86400,
    gaps: findGaps(bars, info.step, tolerance),
    bars,
  };
}

/* ------------------------------------------------------ /api/bars */

async function handleBars(url, res) {
  const symbol = url.searchParams.get('symbol') || '';
  const interval = url.searchParams.get('interval') || '';
  const rawLimit = Number(url.searchParams.get('limit') || MAX_BARS);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_BARS, Math.floor(rawLimit))) : MAX_BARS;
  const sym = parseSymbolId(symbol);
  const info = intervalInfo(interval);
  if (!sym || !info) {
    sendJSON(res, 400, { ok: false, error: 'bad symbol/interval' });
    return;
  }
  // 手动刷新必须真的重取：否则 5 分钟缓存会让「刷新」按钮点了没反应
  const invalidate = url.searchParams.get('invalidate') === '1';
  const startSec = Math.floor(Date.now() / 1000) - TWO_YEARS;
  const persist = store.available;
  const head = { 'X-TL-Persist': persist ? 'on' : 'off' };

  try {
    // 没有可写磁盘：退化成单次上游转发，不回填、不落库，客户端照常拿得到数据
    if (!persist) {
      const url2 = sym.kind === 'crypto'
        ? upstreamUrl(sym, interval, { limit: Math.min(PAGE_LIMIT, limit) })
        : upstreamUrl(sym, interval, { endYmd: '20500101', limit: Math.min(PAGE_LIMIT, limit) });
      const bars = mergeCompact([], parseUpstream(sym, await fetchUpstream(url2))).slice(-limit);
      if (!bars.length) {
        sendJSON(res, 502, { ok: false, error: 'no bars from upstream' }, head);
        return;
      }
      sendJSON(res, 200, {
        ok: true, symbol, interval, provider: 'server', persist: false,
        updated: Math.floor(Date.now() / 1000), step: info.step,
        count: bars.length, total: bars.length, truncated: true, gaps: [], bars,
      }, head);
      return;
    }

    const key = encodeKey(symbol, interval);
    let doc = store.read(key);
    const stale = invalidate || !doc || !Array.isArray(doc.bars) || !doc.bars.length
      || (Date.now() / 1000 - (doc.updated || 0)) > 300;   // 5 分钟内的缓存直接命中
    if (stale) {
      let task = inflight.get(key);
      if (!task) {
        task = (async () => {
          const fresh = doc && doc.bars && doc.bars.length
            ? await refreshTail(sym, interval, doc)
            : await backfill(sym, interval, info, startSec);
          const merged = mergeCompact(doc && doc.bars, fresh)
            .filter((b) => b[0] >= startSec - 86400);
          const next = buildDoc(symbol, interval, info, sym, merged, startSec);
          store.write(key, next);
          return next;
        })().finally(() => inflight.delete(key));
        inflight.set(key, task);
      }
      doc = await task;
    }
    if (!doc || !Array.isArray(doc.bars) || !doc.bars.length) {
      sendJSON(res, 502, { ok: false, error: 'no bars from upstream' }, head);
      return;
    }
    const bars = doc.bars.slice(-limit);
    sendJSON(res, 200, {
      ok: true, symbol, interval, provider: 'server', persist: true,
      updated: doc.updated, step: doc.step,
      count: bars.length, total: doc.bars.length,
      truncated: !!doc.truncated, gaps: doc.gaps || [], bars,
    }, head);
  } catch (e) {
    sendJSON(res, 502, { ok: false, error: String((e && e.message) || e) }, head);
  }
}

/* ------------------------------------------------------ 原有代理/静态 */

async function proxy(target, res) {
  let u;
  try {
    u = new URL(target);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('bad url');
    return;
  }
  if (u.protocol !== 'https:' || !ALLOW_HOSTS.has(u.hostname)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('host not allowed');
    return;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const upstream = await fetch(u.toString(), {
      signal: ctrl.signal,
      redirect: 'manual',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json,text/plain,*/*',
        Referer: u.hostname.includes('eastmoney') ? 'https://quote.eastmoney.com/'
          : u.hostname.includes('sina') ? 'https://finance.sina.com.cn/'
            : 'https://www.binance.com/',
      },
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`upstream error: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  // 隐藏目录（尤其是 .bars 落库目录）不能通过静态服务读出去
  if (rel.split('/').some((seg) => seg.startsWith('.'))) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  const file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  const relFile = path.relative(ROOT, file);
  if (!relFile || relFile === '..' || relFile.startsWith(`..${path.sep}`) || path.isAbsolute(relFile)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=60',
    });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/proxy') {
    const target = url.searchParams.get('u');
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('missing u');
      return;
    }
    proxy(target, res);
    return;
  }
  if (url.pathname === '/api/bars') {
    handleBars(url, res);
    return;
  }
  if (url.pathname === '/health') {
    const st = store.stats();
    sendJSON(res, 200, {
      ok: true, ts: Date.now(), persist: store.available,
      keys: st.keys, bytes: st.bytes,
    });
    return;
  }
  serveStatic(url.pathname, res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`TradeLens Mobile → http://0.0.0.0:${PORT} (bars persist: ${store.available ? 'on' : 'off'})`);
  warmUp();
});

/* 预热：云端到交易所/东财的首个请求要花 3~5 秒在 DNS+TLS 上，
 * 提前打一遍把连接池建起来，用户第一次搜索就不会干等。失败无所谓。 */
function warmUp() {
  const targets = [
    'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1',
    'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=BTC_USDT',
    'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600519&fields1=f1&fields2=f51&klt=101&fqt=1&end=20500101&lmt=1',
    'https://searchapi.eastmoney.com/api/suggest/get?type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=1&input=600519',
  ];
  for (const url of targets) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } })
      .then((r) => r.arrayBuffer())
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }
}
