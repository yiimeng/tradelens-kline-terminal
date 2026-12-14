/* 经济数据视图（Infoway）
 *
 * 为什么不是 K 线：Infoway 只提供行情类接口，没有 CPI / GDP / 非农这类
 * **统计发布值**（docs 的 basic symbol type 只有 STOCK_* / CRYPTO / FOREX /
 * FUTURES / ENERGY / METAL / INDICES，试 ECONOMIC 直接 400）。把指数行情画成
 * K 线会被误读成「经济数据的走势」，所以这里用卡片 + 30 日迷你折线：
 *   · 每张卡只回答三件事：现在多少、比昨天涨跌多少、最近一个月往哪走；
 *   · 明确标注「宏观代理指标」，并在页脚说明它不是官方统计值；
 *   · 无权限 / 无 Key / 无数据分别给不同文案，不拿空图糊过去。
 *
 * 真实统计口径的经济数据仍走项目原有的 MACRO:<key> 标的（东财数据中心），
 * 两者互不替代。
 */

import { el } from './util.js';
import { fetchEconSnapshot, clearEconCache, IFW_ECON, IFW_APPLY_URL } from './infoway.js';

const fmtNum = (v, digits = 2) => (Number.isFinite(v)
  ? v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  : '--');

const fmtPct = (v) => {
  if (!Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
};

/** 迷你折线：只画收盘序列，按自身高低点归一化，不画坐标轴 */
function sparkline(closes) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 120 30');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'econ-spark');
  const pts = (closes || []).filter((x) => Number.isFinite(x));
  if (pts.length < 2) return svg;
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const d = pts.map((v, i) => {
    const x = (i / (pts.length - 1)) * 120;
    const y = 28 - ((v - min) / span) * 26;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  poly.setAttribute('points', d);
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', pts[pts.length - 1] >= pts[0] ? 'var(--up)' : 'var(--down)');
  poly.setAttribute('stroke-width', '1.4');
  poly.setAttribute('stroke-linejoin', 'round');
  poly.setAttribute('stroke-linecap', 'round');
  svg.appendChild(poly);
  return svg;
}

function card(def, item) {
  const box = el('div', { class: 'econ-card' });
  box.appendChild(el('div', { class: 'econ-name', text: def.name }));
  box.appendChild(el('div', { class: 'econ-code', text: def.code }));

  if (!item) {
    box.appendChild(el('div', { class: 'econ-state', text: '读取中…' }));
    box.classList.add('loading');
    return box;
  }

  if (item.status !== 'ok') {
    const text = item.status === 'permission' ? '套餐未授权'
      : item.status === 'key' ? '未配置 API Key'
        : item.status === 'quota' ? '当日额度用完'
          : item.status === 'empty' ? '无数据'
            : (item.error || '取数失败');
    box.appendChild(el('div', { class: 'econ-state', text }));
    box.classList.add('bad');
    box.title = item.error || text;
    return box;
  }

  const up = Number.isFinite(item.changePct) && item.changePct >= 0;
  box.appendChild(el('div', { class: `econ-val ${up ? 'up' : 'down'}`, text: fmtNum(item.last) }));
  box.appendChild(el('div', { class: `econ-chg ${up ? 'up' : 'down'}`, text: fmtPct(item.changePct) }));
  box.appendChild(sparkline(item.closes));
  if (item.asOf) {
    const d = new Date(item.asOf * 1000);
    box.title = `${def.note}\n截至 ${d.toLocaleDateString('zh-CN')} 日线收盘`;
  }
  return box;
}

/**
 * 把经济数据看板渲染进一个已存在的弹层容器（settings / 节点菜单共用）。
 * @param {HTMLElement} container
 * @param {{onApply?:Function}} [opts]
 */
export function renderEconPanel(container, opts = {}) {
  const head = el('div', { class: 'pop-head', text: '经济数据 · 宏观指标' });
  container.appendChild(head);

  container.appendChild(el('div', {
    class: 'econ-note',
    text: 'Infoway 目前没有 CPI / GDP / 非农等统计接口。以下为可交易的宏观代理指标（日线收盘），不是官方发布值；统计口径的经济数据请在搜索框输入「CPI / GDP / 非农」走原有 MACRO 标的。',
  }));

  const grid = el('div', { class: 'econ-grid' });
  container.appendChild(grid);

  const cards = new Map();
  for (const def of IFW_ECON) {
    const c = card(def, null);
    cards.set(def.code, c);
    grid.appendChild(c);
  }

  const foot = el('div', { class: 'econ-foot' });
  const status = el('span', { class: 'econ-status', text: '正在取数…' });
  const refresh = el('button', { class: 'node-check', text: '刷新' });
  const apply = el('a', { class: 'econ-apply', href: IFW_APPLY_URL, text: '申请 / 升级 API →' });
  apply.addEventListener('click', (e) => {
    e.preventDefault();
    if (opts.onApply) opts.onApply(); 
  });
  foot.append(status, refresh, apply);
  container.appendChild(foot);

  let busy = false;
  const load = async () => {
    if (busy) return;
    busy = true;
    status.textContent = '正在取数…';
    try {
      let done = 0;
      const items = await fetchEconSnapshot((item) => {
        done += 1;
        const def = IFW_ECON.find((x) => x.code === item.code);
        if (!def) return;
        const fresh = card(def, item);
        const old = cards.get(item.code);
        if (old && old.parentElement) old.replaceWith(fresh);
        cards.set(item.code, fresh);
        status.textContent = `已取 ${done}/${IFW_ECON.length}`;
      });
      const okN = items.filter((x) => x.status === 'ok').length;
      const denied = items.filter((x) => x.status === 'permission').length;
      status.textContent = okN === 0
        ? (denied ? '全部标的当前套餐未授权' : '没有取到数据')
        : `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} · ${okN}/${items.length} 可用`;
    } catch (err) {
      status.textContent = (err && err.message) || '取数失败';
    } finally {
      busy = false;
    }
  };

  refresh.addEventListener('click', () => {
    for (const def of IFW_ECON) {
      const c = card(def, null);
      const old = cards.get(def.code);
      if (old && old.parentElement) old.replaceWith(c);
      cards.set(def.code, c);
    }
    // fetchEconSnapshot 命中本地缓存时不会重发请求；刷新按钮要的是真重取
    clearEconCache();
    load();
  });

  load();
}
