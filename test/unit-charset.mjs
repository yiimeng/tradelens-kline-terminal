/* 响应体编码单测（不联网）
 *
 * 事故：A股自选名称全变成「����ę́」。根因是东财报价主机不可达时降级到腾讯
 * qt.gtimg.cn，它返回 **GBK**（`charset=GBK`），而 fetch 的 `res.text()` 恒按
 * UTF-8 解 → 中文名变成替换字符，再被写进本地名称表，重启也还是乱码。
 *
 * 这里锁死三件事：GBK 能正确解、UTF-8 不受影响、BOM 会被剥掉（JSON.parse 需要）。
 *
 * 跑法：node test/unit-charset.mjs
 */
import { _readTextRes } from '../src/js/feed.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

/** 造一个只实现 readTextRes 用到的那几个方法的假 Response */
const res = (bytes, contentType) => ({
  headers: { get: () => contentType },
  arrayBuffer: async () => Uint8Array.from(bytes).buffer,
});

/* 贵州茅台（GBK：B9F3 D6DD C3A9 CCA8）、上证指数（C9CF D6A4 D6B8 CAFD） */
const GBK_MT = [0xb9, 0xf3, 0xd6, 0xdd, 0xc3, 0xa9, 0xcc, 0xa8];
const GBK_SH = [0xc9, 0xcf, 0xd6, 0xa4, 0xd6, 0xb8, 0xca, 0xfd];

{
  const t = await _readTextRes(res(GBK_MT, 'text/html; charset=GBK'));
  ok('GBK 响应：贵州茅台', t === '贵州茅台' && !/\uFFFD/.test(t), t);
}

{
  const t = await _readTextRes(res(GBK_SH, 'text/html;charset=gb2312'));
  ok('GBK 响应：gb2312 别名同样能解', t === '上证指数', t);
}

{
  // 腾讯真实形态：整行报价文本
  const line = [...'v_sh600519="1~'].map((c) => c.charCodeAt(0)).concat(GBK_MT)
    .concat([...'~600519~1485.00";'].map((c) => c.charCodeAt(0)));
  const t = await _readTextRes(res(line, 'text/html; charset=GBK'));
  ok('GBK 响应：整行报价里的中文名正确', /贵州茅台/.test(t) && !/\uFFFD/.test(t), t.slice(0, 40));
}

{
  const utf8 = [...new TextEncoder().encode('{"name":"贵州茅台"}')];
  const t = await _readTextRes(res(utf8, 'application/json; charset=utf-8'));
  ok('UTF-8 响应：原样返回', JSON.parse(t).name === '贵州茅台', t);
}

{
  // 没有 charset 时按 UTF-8（与 text() 的默认一致）
  const utf8 = [...new TextEncoder().encode('{"a":1}')];
  const t = await _readTextRes(res(utf8, 'application/json'));
  ok('无 charset：按 UTF-8 解', JSON.parse(t).a === 1, t);
}

{
  // BOM：text() 会剥掉，自己解必须也剥，否则 JSON.parse 直接抛
  const bom = [0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":2}')];
  const t = await _readTextRes(res(bom, 'application/json; charset=utf-8'));
  let parsed = null;
  try { parsed = JSON.parse(t); } catch { /* 解析失败就是没剥 */ }
  ok('BOM：解析前已剥掉', parsed && parsed.a === 2, JSON.stringify(t.slice(0, 8)));
}

const fail = R.filter((x) => !x.pass);
for (const x of R) console.log(`${x.pass ? 'ok  ' : 'FAIL'} ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${R.length - fail.length} fail ${fail.length}`);
process.exit(fail.length ? 1 : 0);
