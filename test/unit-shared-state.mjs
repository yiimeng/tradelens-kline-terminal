/* 单元测试：跨窗口共享状态（electron/sharedState.cjs）
 *
 * 只测「主进程唯一副本」这一层的语义：
 *   - rev 单调递增；同内容补丁是 noop（不广播、不涨 rev）
 *   - baseRev 过期必须 conflict + 回传当前快照（窗口据此重放，不静默覆盖）
 *   - 各分组按市场独立合并、去重、上限
 *   - 落盘 → 重开进程能读回（模拟重启）
 *   - 坏档不抛错、留 .bad 现场
 *
 * 用法：node test/unit-shared-state.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { createSharedState, MAX_SYMS } = require(path.join(root, 'electron', 'sharedState.cjs'));

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-shared-'));
const file = path.join(tmpDir, 'shared-state.json');

try {
  const st = createSharedState({ file, debounceMs: 0 });
  const seen = [];
  st.subscribe((ev) => seen.push(ev));

  /* 1. 基本补丁 + rev */
  const r1 = st.patch({ watch: { crypto: ['BTCUSDT', 'ETHUSDT'] } });
  ok('首次补丁成功且 rev=1', r1.ok && r1.rev === 1, `ok=${r1.ok} rev=${r1.rev}`);
  ok('广播带出变化的键', Array.isArray(r1.changed) && r1.changed.includes('watch.crypto'),
    JSON.stringify(r1.changed));
  ok('订阅者收到一次事件', seen.length === 1, `seen=${seen.length}`);

  /* 2. 同内容 = noop，不涨 rev 不广播 */
  const r2 = st.patch({ watch: { crypto: ['BTCUSDT', 'ETHUSDT'] } }, { baseRev: 1 });
  ok('同内容补丁是 noop', r2.ok && r2.noop === true && r2.rev === 1, `rev=${r2.rev} noop=${r2.noop}`);
  ok('noop 不广播', seen.length === 1, `seen=${seen.length}`);

  /* 3. CAS：baseRev 过期必须拒绝并回当前快照 */
  const r3 = st.patch({ watch: { crypto: ['BTCUSDT', 'SOLUSDT'] } }, { baseRev: 0 });
  ok('baseRev 过期被拒（conflict）', r3.ok === false && r3.conflict === true, JSON.stringify({ ok: r3.ok, conflict: r3.conflict }));
  ok('conflict 回传当前快照（rev=1，内容未被改写）',
    r3.snapshot && r3.snapshot.rev === 1 && r3.snapshot.watch.crypto.join(',') === 'BTCUSDT,ETHUSDT',
    r3.snapshot && r3.snapshot.watch.crypto.join(','));

  /* 4. 分组独立：改 metal 不影响 crypto */
  const r4 = st.patch({ metal: ['XAUUSD'], macro: ['MACRO:cn_10y'] }, { baseRev: r3.rev });
  ok('按 rev 重放成功', r4.ok && r4.rev === 2, `rev=${r4.rev}`);
  ok('分组互不污染',
    r4.snapshot.watch.crypto.join(',') === 'BTCUSDT,ETHUSDT' && r4.snapshot.metal.join(',') === 'XAUUSD',
    `${r4.snapshot.watch.crypto.join(',')} | ${r4.snapshot.metal.join(',')}`);

  /* 5. 去重 + 上限 + 非法值过滤 */
  const many = Array.from({ length: 500 }, (_, i) => `S${i}`);
  const r5 = st.patch({ watch: { crypto: ['BTCUSDT', 'BTCUSDT', ...many, 42, '', null] } }, { baseRev: r4.rev });
  ok('去重与上限生效', r5.snapshot.watch.crypto.length <= MAX_SYMS && r5.snapshot.watch.crypto[0] === 'BTCUSDT',
    `len=${r5.snapshot.watch.crypto.length} 首=${r5.snapshot.watch.crypto[0]}`);
  ok('非字符串被丢弃', r5.snapshot.watch.crypto.every((x) => typeof x === 'string' && x), 'ok');

  /* 6. 策略单整体替换（不是 append） */
  const orders = [{ id: 'o1', status: 'running' }, { id: 'o2', status: 'stopped' }];
  const r6 = st.patch({ strategy: { orders } }, { baseRev: r5.rev });
  ok('策略单按整体替换', r6.snapshot.strategy.orders.length === 2 && r6.snapshot.strategy.orders[0].id === 'o1',
    JSON.stringify(r6.snapshot.strategy.orders.map((o) => o.id)));
  const r6b = st.patch({ strategy: { orders: [{ id: 'o9' }] } }, { baseRev: r6.rev });
  ok('再次替换不残留旧单', r6b.snapshot.strategy.orders.length === 1, `len=${r6b.snapshot.strategy.orders.length}`);

  /* 7. 名称表合并（不是覆盖） */
  st.patch({ names: { BTCUSDT: '比特币' } }, { baseRev: r6b.rev });
  const cur = st.get();
  const r7 = st.patch({ names: { ETHUSDT: '以太坊' } }, { baseRev: cur.rev });
  ok('名称表是合并语义',
    r7.snapshot.names.BTCUSDT === '比特币' && r7.snapshot.names.ETHUSDT === '以太坊',
    JSON.stringify(r7.snapshot.names));

  /* 8. 落盘 → 重开读回（模拟重启） */
  st.flush();
  const st2 = createSharedState({ file, debounceMs: 0 });
  const back = st2.get();
  ok('重启后能读回同一份数据',
    back.rev === r7.snapshot.rev && back.names.ETHUSDT === '以太坊'
    && back.strategy.orders.length === 1,
    `rev=${back.rev}/${r7.snapshot.rev} orders=${back.strategy.orders.length}`);
  ok('rev 续写不复位', st2.patch({ metal: ['XAUUSD', 'XAGUSD'] }).rev === back.rev + 1, 'ok');

  /* 9. seedIfEmpty 不覆盖已有数据 */
  const seeded = st2.seedIfEmpty({ watch: { crypto: ['DEFAULT'] } });
  ok('seedIfEmpty 不覆盖非空库', seeded.watch.crypto[0] === 'BTCUSDT' || seeded.watch.crypto[0] === 'S1',
    seeded.watch.crypto.slice(0, 2).join(','));

  /* 10. 坏档：不抛错、留 .bad、回到空库 */
  const badFile = path.join(tmpDir, 'bad.json');
  fs.writeFileSync(badFile, '{ this is not json');
  let threw = false;
  let bad = null;
  try { bad = createSharedState({ file: badFile, debounceMs: 0 }); } catch { threw = true; }
  ok('坏档不抛异常', !threw && !!bad, threw ? 'threw' : 'ok');
  ok('坏档留下 .bad 现场', fs.existsSync(`${badFile}.bad`), `${badFile}.bad`);
  ok('坏档回到空库（rev=0）', bad && bad.get().rev === 0, `rev=${bad && bad.get().rev}`);
  ok('空库可 seed', bad && bad.seedIfEmpty({ watch: { crypto: ['X'] } }).watch.crypto.join(',') === 'X',
    bad && JSON.stringify(bad.get().watch));

  st2.close();
  bad.close();
} catch (e) {
  ok('执行过程无异常', false, 'EXCEPTION: ' + (e && e.message ? e.message : e));
}

try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
