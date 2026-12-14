#!/usr/bin/env node
/* 把「应用内登录导出」的 CoinGlass 状态固化回源码里的出厂默认常量。
 *
 * 只在开发时**显式运行**，程序运行时绝不改写源码：
 *   - release/TradeLens.app 已签名，改写资源会破坏签名；
 *   - 浏览器版 web/public 只有静态资源，没有可写的源码；
 *   - 日常失效更新走 <userData>/coinglass-auth.json（启动时优先读），无需动代码。
 *
 * 用法：
 *   node scripts/sync-coinglass-auth.mjs --dry                  # 只检查，不写
 *   CG_SYNC_ALLOW=1 node scripts/sync-coinglass-auth.mjs        # 真正写回源码
 *   TL_USER_DATA=/path/to/profile node scripts/sync-coinglass-auth.mjs
 *
 * ⚠️ 内置的是第三方站点会话凭据，等同于账号本身。写回源码意味着它可能进入版本库，
 *    所以默认**拒绝执行**，必须显式带 CG_SYNC_ALLOW=1。账号密码不在这个脚本的
 *    管辖范围（它们只存在系统钥匙串加密文件里，任何情况下都不写源码）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'electron', 'coinglassAuth.cjs');

function userDataDir() {
  if (process.env.TL_USER_DATA) return process.env.TL_USER_DATA;
  const h = os.homedir();
  if (process.platform === 'darwin') return path.join(h, 'Library', 'Application Support', 'TradeLens');
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(h, 'AppData', 'Roaming'), 'TradeLens');
  }
  return path.join(h, '.config', 'TradeLens');
}

const src = path.join(userDataDir(), 'coinglass-auth.json');
if (!fs.existsSync(src)) {
  console.error(`找不到导出文件：${src}`);
  console.error('请先在应用里打开 CoinGlass 页 →「登录 / 导出状态」完成一次登录并导出。');
  process.exit(1);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(src, 'utf8'));
} catch (e) {
  console.error(`导出文件不是合法 JSON：${e.message}`);
  process.exit(1);
}

const clean = {
  updatedAt: String(data.updatedAt || ''),
  cookies: Array.isArray(data.cookies) ? data.cookies : [],
  localStorage: data.localStorage && typeof data.localStorage === 'object' ? data.localStorage : {},
};
if (!clean.cookies.length && !Object.keys(clean.localStorage).length) {
  console.error('导出文件是空的，拒绝把空状态写进源码。');
  process.exit(1);
}

const file = fs.readFileSync(TARGET, 'utf8');
const re = /(\/\* BEGIN_BUILTIN_COINGLASS_AUTH \*\/\n)[\s\S]*?(\n\/\* END_BUILTIN_COINGLASS_AUTH \*\/)/;
if (!re.test(file)) {
  console.error('electron/coinglassAuth.cjs 里找不到 BEGIN/END 哨兵，拒绝改写。');
  process.exit(1);
}

const block = `const BUILTIN_COINGLASS_AUTH = ${JSON.stringify(clean, null, 2)};`;
// 用函数式替换：cookie 值里可能出现 $& / $' 等，字符串替换会被当成特殊捕获
const next = file.replace(re, (_m, begin, end) => `${begin}${block}${end}`);
if (process.argv.includes('--dry')) {
  console.log(`DRY RUN：将改写 ${TARGET}（${clean.cookies.length} 条 Cookie）`);
  process.exit(0);
}
// 会话凭据进源码 = 可能进版本库。默认拒绝，必须显式确认。
if (process.env.CG_SYNC_ALLOW !== '1') {
  console.error('拒绝执行：该操作会把 CoinGlass 会话凭据写进源码，可能被提交到版本库。');
  console.error('确实需要（例如离线发行版内置登录态）时，请显式运行：CG_SYNC_ALLOW=1 node scripts/sync-coinglass-auth.mjs');
  process.exit(1);
}
if (next === file) {
  console.log('内容与现有常量一致，未改写。');
  process.exit(0);
}

fs.writeFileSync(TARGET, next, 'utf8');
console.log(`已固化 ${clean.cookies.length} 条 Cookie / ${Object.keys(clean.localStorage).length} 个 origin 到 ${TARGET}`);
console.log('注意：这份源码现在含会话凭据，等同于账号本身；请勿外传，会话过期后重新导出即可。');
