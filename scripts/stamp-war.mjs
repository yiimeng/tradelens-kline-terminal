/* 给多空战场的静态资源写入内容哈希，避免 iframe 继续使用旧版音频/行情代码。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../src/war');
const indexPath = path.join(root, 'index.html');
const appPath = path.join(root, 'js/app.js');
const files = [
  indexPath,
  path.join(root, 'style.css'),
  ...fs.readdirSync(path.join(root, 'js'))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(root, 'js', name)),
];
const hash = crypto.createHash('sha1');
for (const file of files) hash.update(fs.readFileSync(file, 'utf8').replace(/\?v=[A-Za-z0-9]+/g, ''));
const version = hash.digest('hex').slice(0, 8);

let html = fs.readFileSync(indexPath, 'utf8');
let app = fs.readFileSync(appPath, 'utf8');
const before = html + app;
html = html.replace(/(style\.css|app\.js)\?v=[A-Za-z0-9]+/g, `$1?v=${version}`);
app = app.replace(/(feeds\.js|battle\.js|music\.js)\?v=[A-Za-z0-9]+/g, `$1?v=${version}`);
if (html + app === before && !before.includes(`?v=${version}`)) {
  throw new Error('war 资源未找到可更新的版本号');
}
fs.writeFileSync(indexPath, html);
fs.writeFileSync(appPath, app);
console.log(`war version ${version}`);
