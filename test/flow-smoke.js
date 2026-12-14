/* 资金流页冒烟：打开页面、等快照、检查渲染结果（供 TL_EVAL 使用） */
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const page = tl.flow;
    if (!page) throw new Error('资金流页未挂载');

    page.open();
    for (let i = 0; i < 80 && !page.getData(); i += 1) await wait(150);
    const d = page.getData();
    if (!d) throw new Error('快照未加载');

    await wait(400);

    const root = page.root;
    const q = (s) => root.querySelectorAll(s).length;
    const steps = [];

    const need = (name, cond, info) => {
      if (!cond) throw new Error(`${name} 失败 ${info || ''}`);
      steps.push(name);
    };

    need('items', d.items.length > 200, `items=${d.items.length}`);
    need('三表', Object.keys(d.sheets).length === 3);
    need('风险偏好', d.risk.score >= 0 && d.risk.score <= 100, `risk=${d.risk.score.toFixed(1)}`);
    need('流入榜', d.inflow.length === 10);
    need('流出榜', d.outflow.length === 10);
    need('结论', d.conclusions.length >= 4, `n=${d.conclusions.length}`);
    need('板块', d.sectors.length > 10, `n=${d.sectors.length}`);
    need('四象限', d.quadrants.leading + d.quadrants.weakening
      + d.quadrants.improving + d.quadrants.lagging === d.items.length);

    need('卡片渲染', q('.flow-card') >= 5, `cards=${q('.flow-card')}`);
    need('表格行', q('.flow-table tbody tr') > 30, `rows=${q('.flow-table tbody tr')}`);
    need('板块条', q('.sec-row') > 8, `sec=${q('.sec-row')}`);
    need('风险分量', q('.rc') >= 5, `rc=${q('.rc')}`);

    const cv = root.querySelector('.rrg-canvas');
    need('RRG 画布', cv && cv.width > 100 && cv.height > 100, cv ? `${cv.width}x${cv.height}` : 'no canvas');

    // 切 tab 后表格行数应变化
    const before = q('.flow-table tbody tr');
    page.setTab('Industry');
    await wait(120);
    const after = q('.flow-table tbody tr');
    need('切换行业表', after !== before && after > 30, `${before} -> ${after}`);
    page.setTab('Assets');

    // 排序：点「代码」表头应改变首行
    const firstBefore = root.querySelector('.flow-table tbody tr td').textContent;
    const ths = [...root.querySelectorAll('.flow-table th')];
    const th = ths.find((x) => x.textContent.includes('代码'));
    th.click();
    await wait(120);
    const firstAfter = root.querySelector('.flow-table tbody tr td').textContent;
    need('表头排序', firstBefore !== firstAfter, `${firstBefore} -> ${firstAfter}`);

    // 搜索过滤
    const input = root.querySelector('.flow-search');
    input.value = 'ewz';
    input.dispatchEvent(new Event('input'));
    await wait(120);
    const filtered = q('.flow-table tbody tr');
    need('搜索过滤', filtered === 1, `rows=${filtered}`);
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await wait(80);

    return {
      ok: true,
      steps,
      items: d.items.length,
      updated: d.updated,
      risk: Math.round(d.risk.score),
      mood: d.risk.mood,
      quadrants: d.quadrants,
      top: d.inflow.slice(0, 3).map((x) => `${x.ticker}:${Math.round(x.forecastScore)}`),
      bottom: d.outflow.slice(0, 3).map((x) => `${x.ticker}:${Math.round(x.forecastScore)}`),
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
})();
