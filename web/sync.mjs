/* 发布前同步：把桌面版 src/ 原样复制成自包含的 public/，只做两处浏览器适配
 *
 *  1) index.html 的 CSP connect-src 放宽到同源 + https/wss：
 *     桌面版是 app:// 协议 + 固定域名白名单；浏览器版行情走同源 /api/net，
 *     WebSocket 仍直连交易所，需要允许 https:/wss:。
 *  2) 在 bootcheck.js 之前注入 browser-native.js，提供 window.native 兼容层。
 *
 * src/ 一行不改，桌面版 / Electron 打包完全不受影响。
 * 跑法：node sync.mjs（发布前必跑）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');
const OUT = path.join(__dirname, 'public');

if (!fs.existsSync(path.join(SRC, 'index.html'))) {
  throw new Error(`找不到桌面版入口：${SRC}/index.html`);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.cpSync(SRC, OUT, { recursive: true });

const htmlPath = path.join(OUT, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');

const cspBefore = html;
html = html.replace(/connect-src[^;]*/, "connect-src 'self' https: wss:");
if (html === cspBefore) throw new Error('index.html 适配失败：CSP 格式变了');

const scriptBefore = html;
html = html.replace(
  '<script src="./js/bootcheck.js"></script>',
  '<script src="./js/browser-native.js"></script>\n  <script src="./js/bootcheck.js"></script>',
);
if (html === scriptBefore) throw new Error('index.html 适配失败：bootcheck script 标签格式变了');
fs.writeFileSync(htmlPath, html, 'utf8');
fs.copyFileSync(
  path.join(__dirname, 'browser-native.js'),
  path.join(OUT, 'js', 'browser-native.js'),
);
execFileSync(process.execPath, [path.join(__dirname, '../scripts/stamp-war.mjs'), path.join(OUT, 'war')], { stdio: 'inherit' });

const count = fs.readdirSync(path.join(OUT, 'js')).length;
console.log(`ok web/public 已同步：js ${count} 个文件，CSP 与 native 兼容层已注入`);
