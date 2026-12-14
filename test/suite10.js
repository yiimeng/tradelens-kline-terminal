/* 资金流向页测试套件：数据解析 / 分析引擎 / 页面渲染 / 交互 / 在线刷新
 * 用法：TL_EVAL=test/suite10.js electron .
 */
(async () => {
  const R = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (fn()) return true; } catch { /* retry */ }
      await wait(150);
    }
    return false;
  };
  const test = async (name, fn) => {
    try {
      const r = await fn();
      R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
    } catch (e) {
      R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
    }
  };

  try {
    const tl = window.tradelens;
    if (!tl) throw new Error('tradelens 未启动');
    const page = tl.flow;
    if (!page) throw new Error('资金流页未挂载');

    const M = await import('app://tradelens/js/memo.js');

    /* ------------------------------------------------------------ CSV 解析 */
    await test('解析/CSV 引号与逗号', () => {
      const rows = M.parseCSV('a,"b,c",d\n"x""y",2,3\n');
      return { pass: rows.length === 2 && rows[0][1] === 'b,c' && rows[1][0] === 'x"y', info: JSON.stringify(rows) };
    });

    await test('解析/百分比与数字', () => {
      const ok = M.toPct('-0.40%') === -0.004 && M.toPct('1.25%') === 0.0125
        && M.toNum('155.90') === 155.9 && M.toNum('') === null;
      return { pass: ok, info: `${M.toPct('-0.40%')} ${M.toNum('155.90')}` };
    });

    await test('解析/中文名拆分', () => {
      const a = M.splitNameCell('iShares MSCI Brazil ETF=巴西ETF');
      const b = M.splitNameCell('"新兴市场"');
      const c = M.splitNameCell('Vanguard Real Estate ETF =');
      const ok = a.en === 'iShares MSCI Brazil ETF' && a.cn === '巴西ETF'
        && b.cn === '新兴市场' && b.en === ''
        && c.en === 'Vanguard Real Estate ETF' && c.cn === '';
      return { pass: ok, info: `${a.en}|${a.cn} / ${b.cn} / ${c.cn}` };
    });

    await test('解析/表头与分类层级（中文表格式）', () => {
      const csv = [
        ',,Assets[资产],,,,,,,,,,,,,,,,',
        ',,2026-10-25,,,,,,,,,,,,,,,,',
        ',,Ticker,Name,Price,1D%,60-Day Trend,20R,60R,120R,Rank,REL5,REL20,REL60,REL120,From 2025-12-31,,Tradetime',
        ',,1. EQUITIES,"""股票""",,,,,,,,,,,,,,,,',
        ',,Global Markets,"""MSCI全球ETF""",,,,,,,,,,,,,,,,',
        ',,VT,Vanguard Total World=全球股市ETF,155.90,-0.40%,,42,60,77,63,0.08%,-1.10%,-1.39%,-2.42%,10.52%,,20:00',
        ',,2. FIXED-INCOME,"""固定收益""",,,,,,,,,,,,,,,,',
        ',,BND,Vanguard Total Bond=全债市ETF,71.20,-0.22%,,78,56,53,59,1.70%,2.05%,-1.62%,-5.75%,-3.87%,,16:00',
      ].join('\n');
      const p = M.parseSheet('Assets', csv);
      const vt = p.items.find((x) => x.ticker === 'VT');
      const ok = p.items.length === 2 && p.sections.length === 2
        && p.updated === '2026-10-25'
        && vt && vt.section === 'EQUITIES' && vt.sectionCn === '股票'
        && vt.group === 'Global Markets' && vt.groupCn === 'MSCI全球ETF'
        && vt.groupLabel === 'MSCI全球ETF'
        && vt.cn === '全球股市ETF' && vt.name === 'Vanguard Total World'
        && Math.abs(vt.r60 - 60) < 1e-9 && Math.abs(vt.rel5 - 0.0008) < 1e-9
        && Math.abs(vt.price - 155.9) < 1e-9;
      return {
        pass: ok,
        info: `${p.items.length} 只 / ${p.sections.length} 类 / ${vt && vt.sectionCn}·${vt && vt.groupCn}·${vt && vt.cn}`,
      };
    });

    await test('解析/交易所前缀剥离', () => {
      const csv = ',,Ticker,Name,Price\n,,BATS:INDA,iShares India=印度ETF,46.46\n';
      const p = M.parseSheet('Assets', csv);
      return {
        pass: p.items[0].ticker === 'INDA' && p.items[0].rawTicker === 'BATS:INDA' && p.items[0].cn === '印度ETF',
        info: p.items[0].ticker,
      };
    });

    /* -------------------------------------------------------------- 快照 */
    page.open();
    const loaded = await waitFor(() => page.getData());
    if (!loaded) throw new Error('资金流快照未加载');
    const d = page.getData();

    await test('快照/三表齐全且规模合理', () => {
      const n = Object.keys(d.sheets).length;
      const ok = n === 3 && d.items.length > 200 && d.items.length < 400;
      return { pass: ok, info: `${n} 表 / ${d.items.length} 只` };
    });

    await test('快照/更新时间是日期', () => ({ pass: /^\d{4}-\d{2}-\d{2}$/.test(d.updated || ''), info: d.updated }));

    await test('快照/每条都有代码与分类', () => {
      const bad = d.items.filter((x) => !x.ticker || !x.sheet || !x.section);
      return { pass: bad.length === 0, info: `异常 ${bad.length}` };
    });

    await test('快照/数值字段在合理区间', () => {
      const bad = d.items.filter((x) => (x.r20 != null && (x.r20 < 0 || x.r20 > 100))
        || (x.r60 != null && (x.r60 < 0 || x.r60 > 100))
        || (x.chg1d != null && Math.abs(x.chg1d) > 0.5)
        || (x.price != null && x.price <= 0));
      return { pass: bad.length === 0, info: `异常 ${bad.length}` };
    });

    await test('快照/中文名覆盖 ≥95%', () => {
      const withCn = d.items.filter((x) => x.cn).length;
      const rate = withCn / d.items.length;
      const noLabel = d.items.filter((x) => !x.groupLabel).length;
      return { pass: rate >= 0.95 && noLabel === 0, info: `${withCn}/${d.items.length} 中文 · ${noLabel} 无分类` };
    });

    /* ---------------------------------------------------------- 分析引擎 */
    await test('分析/四象限覆盖全部标的', () => {
      const q = d.quadrants;
      const sum = q.leading + q.weakening + q.improving + q.lagging;
      return { pass: sum === d.items.length, info: JSON.stringify(q) };
    });

    await test('分析/象限定义自洽', () => {
      const bad = d.items.filter((x) => {
        const x1 = x.r60 - 50;
        const y1 = x.r20 - x.r60;
        const want = x1 >= 0 ? (y1 >= 0 ? 'leading' : 'weakening') : (y1 >= 0 ? 'improving' : 'lagging');
        return x.quadrant !== want;
      });
      return { pass: bad.length === 0, info: `不一致 ${bad.length}` };
    });

    await test('分析/流速等于 5 日日均超额', () => {
      const x = d.items.find((i) => i.rel5 != null);
      return { pass: Math.abs(x.velocity - x.rel5 / 5) < 1e-12, info: `${x.ticker} ${x.velocity}` };
    });

    await test('分析/加速度等于流速减 20 日日均', () => {
      const x = d.items.find((i) => i.accel != null);
      return { pass: Math.abs(x.accel - (x.a5 - x.a20)) < 1e-12, info: `${x.ticker} ${x.accel.toFixed(5)}` };
    });

    await test('分析/评分落在 0-100', () => {
      const bad = d.items.filter((x) => !(x.flowScore >= 0 && x.flowScore <= 100
        && x.forecastScore >= 0 && x.forecastScore <= 100));
      return { pass: bad.length === 0, info: `越界 ${bad.length}` };
    });

    await test('分析/流入榜按预测分降序', () => {
      const s = d.inflow.map((x) => x.forecastScore);
      const ok = s.every((v, i) => i === 0 || s[i - 1] >= v - 1e-9) && s[0] >= 60;
      return { pass: ok, info: `${s[0].toFixed(0)}…${s[s.length - 1].toFixed(0)}` };
    });

    await test('分析/流出榜按预测分升序', () => {
      const s = d.outflow.map((x) => x.forecastScore);
      const ok = s.every((v, i) => i === 0 || s[i - 1] <= v + 1e-9) && s[0] <= 50;
      return { pass: ok, info: `${s[0].toFixed(0)}…${s[s.length - 1].toFixed(0)}` };
    });

    await test('分析/风险偏好各分量齐备', () => {
      const r = d.risk;
      const ok = r.components.length >= 5 && r.score >= 0 && r.score <= 100
        && ['进攻', '中性', '防御'].includes(r.mood);
      return { pass: ok, info: `${r.score.toFixed(0)} ${r.mood} / ${r.components.length} 项` };
    });

    await test('分析/股债分量与原始数据一致', () => {
      const spy = d.items.find((x) => x.ticker === 'SPY');
      const tlt = d.items.find((x) => x.ticker === 'TLT');
      const c = d.risk.components.find((x) => x.key === 'equityBond');
      const want = (spy.rel20 - tlt.rel20) * 100;
      return { pass: Math.abs(c.delta - want) < 1e-6, info: `${c.delta.toFixed(2)} vs ${want.toFixed(2)}` };
    });

    await test('分析/板块聚合均值正确', () => {
      const s = d.sectors[0];
      const rows = d.items.filter((x) => `${x.sheet}::${x.section}::${x.group}` === s.key);
      const avg = rows.reduce((a, x) => a + x.flowScore, 0) / rows.length;
      return { pass: Math.abs(s.flow - avg) < 1e-9 && s.n === rows.length, info: `${s.group} ${s.flow.toFixed(1)}` };
    });

    await test('分析/板块按流向降序', () => {
      const s = d.sectors.map((x) => x.flow);
      return { pass: s.every((v, i) => i === 0 || s[i - 1] >= v - 1e-9), info: `${s[0].toFixed(0)}…${s[s.length - 1].toFixed(0)}` };
    });

    await test('分析/结论覆盖风险与主线', () => {
      const tags = d.conclusions.map((c) => c.tag);
      return { pass: tags.includes('风险偏好') && tags.includes('资金主线') && tags.length >= 4, info: tags.join(',') };
    });

    /* ------------------------------------------------------------ 页面 */
    await wait(300);
    const q = (s) => page.root.querySelectorAll(s).length;

    await test('页面/默认打开资产表', () => ({ pass: q('.flow-table tbody tr') > 60, info: `${q('.flow-table tbody tr')} 行` }));

    await test('页面/风险仪表与结论渲染', () => {
      const num = page.root.querySelector('.risk-num');
      return { pass: q('.rc') >= 5 && q('.vd') >= 4 && num && Number(num.textContent) === Math.round(d.risk.score), info: num && num.textContent };
    });

    await test('页面/流入流出各 8 行', () => {
      const heads = [...page.root.querySelectorAll('.fl-head')].map((x) => x.textContent.trim());
      return { pass: q('.fl-row') === 16 && heads.length === 2, info: `${q('.fl-row')} 行 / ${heads.join('|')}` };
    });

    await test('页面/RRG 画布已绘制', () => {
      const cv = page.root.querySelector('.rrg-canvas');
      const ctx = cv.getContext('2d');
      const px = ctx.getImageData(Math.round(cv.width / 2), Math.round(cv.height / 2), 1, 1).data;
      return { pass: cv.width > 100 && cv.height > 100 && px[3] > 0, info: `${cv.width}x${cv.height}` };
    });

    await test('页面/切到行业表行数变化', async () => {
      const before = q('.flow-table tbody tr');
      page.setTab('Industry');
      await wait(120);
      const after = q('.flow-table tbody tr');
      page.setTab('Assets');
      await wait(80);
      return { pass: after !== before && after > 60, info: `${before} -> ${after}` };
    });

    await test('页面/表格显示中文名与中文分类', () => {
      const rows = [...page.root.querySelectorAll('.flow-table tbody tr')];
      const row = rows.find((r) => r.children[0] && r.children[0].textContent === 'SPY');
      if (!row) return { pass: false, info: '未找到 SPY 行' };
      const nm = row.children[1].textContent;
      const grp = row.children[2].textContent;
      const hasCn = (s) => /[\u4e00-\u9fa5]/.test(s);
      return { pass: hasCn(nm) && hasCn(grp), info: `${nm} / ${grp}` };
    });

    await test('页面/搜索过滤命中单只', async () => {
      const input = page.root.querySelector('.flow-search');
      input.value = 'ewz';
      input.dispatchEvent(new Event('input'));
      await wait(120);
      const n = q('.flow-table tbody tr');
      const txt = page.root.querySelector('.flow-table tbody tr td').textContent;
      input.value = '';
      input.dispatchEvent(new Event('input'));
      await wait(80);
      return { pass: n === 1 && txt === 'EWZ', info: `${n} 行 / ${txt}` };
    });

    await test('页面/点表头切换排序方向', async () => {
      // 每次重渲染会重建表头节点，必须重新查询
      const getTh = () => [...page.root.querySelectorAll('.flow-table th')]
        .find((x) => x.textContent.includes('代码'));
      const firstCell = () => page.root.querySelector('.flow-table tbody tr td').textContent;

      const before = firstCell();
      getTh().click();
      await wait(120);
      const after = firstCell();
      const arrowDown = getTh().textContent.includes('↓');
      getTh().click();
      await wait(120);
      const back = firstCell();
      const arrowUp = getTh().textContent.includes('↑');

      // 降序首行应是字母最大，升序首行应是字母最小
      return {
        pass: before !== after && back !== after && after > back && arrowDown && arrowUp,
        info: `${before}->${after}->${back} arrow=${arrowDown}/${arrowUp}`,
      };
    });

    await test('页面/Esc 关闭且键盘不落到图表', async () => {
      const c = tl.charts[0].chart;
      const before = c.interval;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
      await wait(120);
      const stillOpen = page.isOpen();
      const sameInterval = c.interval === before;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(150);
      return { pass: stillOpen && sameInterval && !page.isOpen(), info: `open=${stillOpen} closed=${!page.isOpen()}` };
    });

    await test('页面/重新打开保留数据', async () => {
      page.open();
      await wait(200);
      return { pass: page.isOpen() && !!page.getData() };
    });

    /* ---------------------------------------------------------- 在线刷新 */
    await test('刷新/直连 Google Sheet 成功', async () => {
      const before = page.getData().items.length;
      await page.refresh();
      await wait(200);
      const after = page.getData();
      return {
        pass: after.items.length === before && !!after.updated,
        info: `${before} -> ${after.items.length} @${after.updated}`,
      };
    });

    await test('刷新/白名单未放行时给出错误而非崩溃', async () => {
      const api = window.native && window.native.apiGet;
      if (!api) return { pass: true, info: '无 native，跳过' };
      const res = await api('https://example.com/x.csv');
      return { pass: res && res.ok === false && res.status === 403, info: `status=${res && res.status}` };
    });

    /* ------------------------- 站外看板：入口在顶栏收藏夹，资金流页只承载查看器 */
    page.close();
    const pass = R.filter((x) => x.pass).length;
    return { total: R.length, pass, fail: R.length - pass, failed: R.filter((x) => !x.pass), all: R };
  } catch (e) {
    return { fatal: e.message, stack: String(e.stack || '').split('\n').slice(0, 5), partial: R };
  }
})();
