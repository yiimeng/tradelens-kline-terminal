/* TradeLens 桌面完整版 —— 浏览器部署的单端口 HTTP 服务
 *
 * 桌面版由 Electron 主进程提供三件事：app:// 协议加载、白名单行情代理、磁盘 K 线缓存。
 * 这里用同源 HTTP 等价实现，配合 public/js/browser-native.js 的 window.native 兼容层，
 * src/ 源码不需要任何改动。
 *
 *   GET  /api/net?u=<encoded>   行情代理（白名单 + 超时 + 必要 Referer），返回 {ok,status,body}
 *   GET  /api/cache?key=       读 K 线缓存
 *   POST /api/cache?key=       写 K 线缓存（body 为 rows JSON）
 *   DEL  /api/cache            清空缓存
 *   GET  /api/cache/stats      缓存统计
 *
 * 磁盘不可写时缓存接口退化成空读 / 不落盘，前端本身还有一层内存缓存，不影响看图。
 * 启动：node server.mjs（监听 process.env.PORT，绑定 0.0.0.0）
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');const CACHE_DIR = process.env.TL_DATA_DIR || path.join(__dirname, '.cache');
const PORT = Number(process.env.PORT || 8080);
const NET_TIMEOUT_MS = 12000;

/* Pine 运行时：和桌面版共用 electron/pineHost.cjs（同一份 worker + vendor 的 PineTS）。
 * 用 createRequire 是因为那段代码是 CJS（Electron 主进程直接用 require 加载）。 */
const nodeRequire = createRequire(import.meta.url);
let pineHostMod = null;
const pineHost = async () => {
  if (!pineHostMod) pineHostMod = nodeRequire(path.join(__dirname, '..', 'electron', 'pineHost.cjs'));
  return pineHostMod;
};

/* 共享状态：浏览器版没有主进程，但服务端同样是 Node —— 直接复用同一份
 * electron/sharedState.cjs（单一实现，避免两侧语义漂移）。文件落在 CACHE_DIR。 */
let sharedStore = null;
const sharedOf = () => {
  if (!sharedStore) {
    const { createSharedState } = nodeRequire(path.join(__dirname, '..', 'electron', 'sharedState.cjs'));
    sharedStore = createSharedState({ file: path.join(CACHE_DIR, 'shared-state.json'), debounceMs: 0 });
  }
  return sharedStore;
};

/* 与 electron/main.cjs::ALLOWED_HOSTS 保持一致，避免变成开放转发器 */
const ALLOWED_HOSTS = [
  'api.binance.com', 'stream.binance.com', 'fapi.binance.com',
  'data-api.binance.vision', 'data-stream.binance.vision',
  'api.binance.us',
  'www.okx.com', 'ws.okx.com',
  'api.gateio.ws', 'fx-ws.gateio.ws',
  'api.lbkex.com',
  'push2his.eastmoney.com', 'push2.eastmoney.com', 'searchapi.eastmoney.com',
  'datacenter-web.eastmoney.com',
  'd.10jqka.com.cn',
  'web.ifzq.gtimg.cn', 'ifzq.gtimg.cn', 'qt.gtimg.cn',
  'stock.finance.sina.com.cn', 'hq.sinajs.cn', 'vip.stock.finance.sina.com.cn',
  'stock2.finance.sina.com.cn',
  'docs.google.com',
  'query1.finance.yahoo.com', 'query2.finance.yahoo.com',
  'api.alternative.me', 'cdn.cboe.com',
  'www.bitbo.io', 'bitbo.io',
  'api.exchange.coinbase.com',
  // Infoway：加密 / A股 / 美股 / 指数 / 商品的统一行情（apiKey 走请求头）
  'data.infoway.io',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const sendJSON = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
};

const cacheFile = (key) => path.join(
  CACHE_DIR,
  `${crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 32)}.json`,
);

/** 只放行 Infoway 的 apiKey 头，值限字符集与长度；其它一律忽略 */
function extraApiHeaders(host, key) {
  const v = typeof key === 'string' ? key.trim() : '';
  return host === 'data.infoway.io' && /^[A-Za-z0-9._-]{1,256}$/.test(v) ? { apiKey: v } : {};
}

/** 按响应头 charset 解码：fetch 的 text() 恒按 UTF-8，而腾讯行情 / 新浪 hq 是 GBK，
 *  直接 text() 会把中文名解成「�」。与 electron/main.cjs::readBody 同构。 */
async function readBody(r) {
  const buf = Buffer.from(await r.arrayBuffer());
  const ct = (r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-type') : '') || '';
  const m = /charset\s*=\s*"?([\w-]+)/i.exec(ct);
  const cs = (m ? m[1] : 'utf-8').toLowerCase();
  let text;
  if (/^(utf-?8|utf8)$/.test(cs)) text = buf.toString('utf8');
  else {
    try { text = new TextDecoder(cs).decode(buf); } catch { text = buf.toString('utf8'); }
  }
  // text() 会按规范去掉 BOM，Buffer.toString 不会 —— 留着 JSON.parse 会直接抛错
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

async function proxyNet(target, res, payload = null, apiKey = '') {
  let parsed;
  try { parsed = new URL(target); } catch {
    return sendJSON(res, 200, { ok: false, status: 400, body: 'bad url' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !ALLOWED_HOSTS.includes(parsed.hostname)) {
    return sendJSON(res, 200, { ok: false, status: 403, body: 'host not allowed' });
  }
  const referer = (parsed.hostname === 'hq.sinajs.cn'
    || parsed.hostname === 'vip.stock.finance.sina.com.cn')
    ? { Referer: 'https://finance.sina.com.cn' }
    : parsed.hostname === 'd.10jqka.com.cn'
      ? { Referer: 'https://stockpage.10jqka.com.cn/' }
      : {};
  try {
    const r = await fetch(target, {
      method: payload != null ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        ...(payload != null ? { 'Content-Type': 'application/json' } : {}),
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
          + '(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: '*/*',
        ...referer,
        ...extraApiHeaders(parsed.hostname, apiKey),
      },
      ...(payload != null ? { body: payload } : {}),
      signal: AbortSignal.timeout(NET_TIMEOUT_MS),
    });
    const text = await readBody(r);
    return sendJSON(res, 200, { ok: r.ok, status: r.status, body: text });
  } catch (err) {
    const msg = err && err.name === 'TimeoutError'
      ? `timeout ${NET_TIMEOUT_MS}ms`
      : String(err && err.message ? err.message : err);
    return sendJSON(res, 200, { ok: false, status: 0, body: msg });
  }
}

/**
 * 本机大模型代理（浏览器版）。桌面版走主进程 IPC，这里只是把同一份 payload
 * 转发给 **服务端启动时用 TL_LLM_BASE 指定的** loopback 地址 —— 不允许前端指定
 * 任意 URL，避免变成开放代理。不设该变量则本接口直接返回未配置。
 */
const LLM_BASE = String(process.env.TL_LLM_BASE || '').replace(/\/+$/, '');
async function proxyLlm(payload, res) {
  if (!LLM_BASE) {
    return sendJSON(res, 503, {
      ok: false, status: 503,
      body: JSON.stringify({ error: { message: '未配置模型接口：启动服务时设置 TL_LLM_BASE，例如 TL_LLM_BASE=http://127.0.0.1:11434/v1' } }),
    });
  }
  const mode = payload && payload.mode === 'models' ? 'models' : 'chat';
  const target = mode === 'models' ? `${LLM_BASE}/models` : `${LLM_BASE}/chat/completions`;
  const timeout = mode === 'models' ? 6000 : 180000;
  try {
    const init = mode === 'models' ? { method: 'GET' } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: payload.model,
        messages: Array.isArray(payload.messages) ? payload.messages : [],
        temperature: Number.isFinite(payload.temperature) ? payload.temperature : 0.2,
        max_tokens: Number.isFinite(payload.max_tokens) ? payload.max_tokens : 2400,
        stream: false,
        ...(payload.response_format ? { response_format: payload.response_format } : {}),
      }),
    };
    const r = await fetch(target, { ...init, signal: AbortSignal.timeout(timeout) });
    return sendJSON(res, 200, { ok: r.ok, status: r.status, body: await readBody(r) });
  } catch (err) {
    const msg = err && err.name === 'TimeoutError' ? `timeout ${timeout}ms`
      : String(err && err.message ? err.message : err);
    return sendJSON(res, 200, { ok: false, status: 0, body: msg });
  }
}

async function cacheHandler(url, req, res) {
  const key = url.searchParams.get('key');
  try {
    if (req.method === 'GET' && url.pathname === '/api/cache/stats') {
      const names = await fsp.readdir(CACHE_DIR).catch(() => []);
      let bytes = 0;
      for (const n of names) {
        const st = await fsp.stat(path.join(CACHE_DIR, n)).catch(() => null);
        if (st) bytes += st.size;
      }
      return sendJSON(res, 200, { files: names.length, bytes });
    }
    if (req.method === 'DELETE') {
      await fsp.rm(CACHE_DIR, { recursive: true, force: true }).catch(() => {});
      return sendJSON(res, 200, { ok: true });
    }
    if (!key) return sendJSON(res, 200, { rows: null });
    const file = cacheFile(key);
    if (req.method === 'GET') {
      const raw = await fsp.readFile(file, 'utf8').catch(() => null);
      if (!raw) return sendJSON(res, 200, { rows: null });
      try { return sendJSON(res, 200, { rows: JSON.parse(raw) }); }
      catch { return sendJSON(res, 200, { rows: null }); }
    }
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rows = JSON.parse(Buffer.concat(chunks).toString('utf8') || '[]');
      await fsp.mkdir(CACHE_DIR, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(rows), 'utf8');
      return sendJSON(res, 200, { ok: true });
    }
    return sendJSON(res, 200, { ok: false });
  } catch {
    // 只读沙箱 / JSON 非法：缓存不可用时前端会自动退回内存缓存
    return sendJSON(res, 200, { rows: null, ok: false });
  }
}

function serveStatic(pathname, res) {
  let rel;
  try { rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); }
  catch { res.writeHead(400); res.end('bad path'); return; }
  const file = path.resolve(PUBLIC, `.${rel}`);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); }
  catch { res.writeHead(400); res.end('bad request'); return; }

  if (url.pathname === '/api/net') {
    // 浏览器版同样要支持 JSON POST：Infoway 的 K 线接口走 POST。
    // apiKey 由 browser-native 放在 x-tl-apikey 头里，不进 URL / 访问日志。
    let body = null;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = Buffer.concat(chunks).toString('utf8') || '{}';
    }
    const apiKey = req.headers['x-tl-apikey'] || '';
    return void proxyNet(url.searchParams.get('u') || '', res, body, apiKey);
  }
  if (url.pathname === '/api/cache' || url.pathname === '/api/cache/stats') {
    return void cacheHandler(url, req, res);
  }
  if (url.pathname === '/api/llm') {
    // 浏览器版没有主进程 IPC，改为同源代理到本机 magpie（固定 loopback，不接受任意 URL）
    let payload = {};
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { return sendJSON(res, 400, { ok: false, status: 400, body: 'bad json' }); }
    }
    return void proxyLlm(payload, res);
  }
  if (url.pathname === '/api/pine') {
    // Pine 脚本执行：与桌面版共用 electron/pineWorker.cjs（PineTS 需要 Function 构造器，
    // 不能放浏览器里跑，否则撞 CSP）。这里只做体积/形状校验。
    if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, error: 'POST only' });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 8 * 1024 * 1024) return sendJSON(res, 413, { ok: false, error: '请求体过大' });
      chunks.push(c);
    }
    let payload = null;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
    if (!payload || typeof payload.source !== 'string' || !payload.source.trim()) {
      return sendJSON(res, 400, { ok: false, error: '脚本为空' });
    }
    const bars = payload.bars;
    if (!bars || !Array.isArray(bars.t) || !bars.t.length) {
      return sendJSON(res, 400, { ok: false, error: '没有 K 线数据' });
    }
    try {
      const { runPine } = await pineHost();
      const data = await runPine(payload, { key: String(payload.key || ''), timeout: 20000 });
      return sendJSON(res, 200, { ok: true, data });
    } catch (err) {
      return sendJSON(res, 200, { ok: false, error: String((err && err.message) || err) });
    }
  }
  if (url.pathname === '/api/state') {
    const store = sharedOf();
    if (req.method === 'GET') return sendJSON(res, 200, store.get());
    if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, error: 'GET/POST only' });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4 * 1024 * 1024) return sendJSON(res, 413, { ok: false, error: '请求体过大' });
      chunks.push(c);
    }
    let payload = null;
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { return sendJSON(res, 400, { ok: false, error: 'bad json' }); }
    const p = payload && typeof payload === 'object' ? payload : {};
    return sendJSON(res, 200, store.patch(p.patch, {
      baseRev: Number.isFinite(p.baseRev) ? p.baseRev : null,
      origin: 'web',
    }));
  }
  if (url.pathname === '/api/app-info') {
    return sendJSON(res, 200, { version: '1.0.0', platform: 'web', web: true });
  }
  if (url.pathname === '/api/capi') {
    return sendJSON(res, 200, { ok: false, status: 501, body: 'capi unavailable (web build)' });
  }
  if (url.pathname.startsWith('/api/')) return sendJSON(res, 404, { error: 'unknown api' });
  serveStatic(url.pathname, res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`TradeLens Web → http://0.0.0.0:${PORT} (public: ${PUBLIC})`);
});
