/* AI 提示词与「程序能力清单」单测：模型必须知道程序里有什么、以及哪些能进回测。
 * 纯 Node；aiCatalog 会连带加载 indicators.js（纯函数注册表），不触网。
 * 跑法：node test/unit-ai-prompt.mjs
 */
import { INDICATOR_ORDER } from '../src/js/indicators.js';
import { catalogText, programText, activeIndicatorsText, colorConvention } from '../src/js/aiCatalog.js';
import { buildMessages, crossSymbolNotes, buildContext } from '../src/js/aiStrategy.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

/* --------------------------------------------------- 指标清单 */
{
  const cat = catalogText();
  const missing = INDICATOR_ORDER.filter((id) => !cat.includes(`- ${id}「`));
  ok('清单覆盖注册表里的每一个指标', missing.length === 0, `缺: ${missing.join(',')}`);
  ok('清单没有「未登记语义」的兜底项', !cat.includes('未登记语义'));
  ok('TWO 的三色规则被写清楚',
    cat.includes('强多 = 收盘 > EMA20') && cat.includes('20 根前收盘') && cat.includes('shift'));
  ok('不可回测的指标被明确标出', cat.includes('VRVP') && cat.includes('❌ 无法回测'));
  ok('可组合表达的指标给出写法', cat.includes('✅ 需组合表达') && cat.includes('TWO'));
  ok('参数列表不会无限膨胀', cat.includes('…共'));
}

/* --------------------------------------------------- 程序全貌 */
{
  const p = programText();
  for (const kw of ['BTCUSDT.P', '600519.SH', '00700.HK', 'AAPL.US', '000001.IDX',
    'GC00Y.MT', 'EURUSD.FX', 'MACRO:cn_cpi', '1m / 5m / 15m / 30m / 1h / 4h / 1d / 1w / 1M']) {
    ok(`全貌包含 ${kw}`, p.includes(kw));
  }
  ok('写明单标的单周期限制', p.includes('不支持跨标的 / 跨周期'));
  ok('写明成交口径', p.includes('止损 / 止盈是限价单') && p.includes('止损优先'));
  ok('写明与回测无关的功能', p.includes('资金流页') && p.includes('Bar Replay'));
  ok('写明盘前盘后不进 K 线', p.includes('盘前/盘后'));
}

/* --------------------------------------------------- 图上指标 / 配色 */
{
  const chart = {
    updown: 'cn',
    indicators: [
      { type: 'TWO', visible: true, params: { moveLabel: 0, colorBars: 1 } },
      { type: 'MACD', visible: true, params: { fast: 12, slow: 26, signal: 9 } },
      { type: 'RSI', visible: false, params: {} },
    ],
  };
  const t = activeIndicatorsText(chart);
  ok('列出图上指标并带实际参数',
    t.includes('TWO') && t.includes('MACD') && /MACD[^\n]*12/.test(t) && /MACD[^\n]*26/.test(t), t);
  ok('隐藏的指标不列', !t.includes('RSI'));
  ok('空图有明确说明', /没有额外指标/.test(activeIndicatorsText({ indicators: [] })));
  ok('中国配色', colorConvention({ updown: 'cn' }).includes('涨=红'));
  ok('美式配色', colorConvention({ updown: 'us' }).includes('涨=绿'));
}

/* --------------------------------------------------- 提示词组装 */
{
  const bars = Array.from({ length: 60 }, (_, i) => ({
    t: 1700000000 + i * 300, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, v: 10,
  }));
  const ctx = buildContext({ symbol: 'BTCUSDT', interval: '5m', bars, updown: 'cn', indicators: [] },
    { peers: ['BTCUSDT', 'ETHUSDT'] });
  const [sys, user] = buildMessages('用 MACD 金叉买入', ctx);
  ok('系统提示词带指标清单', sys.content.includes('TWO 双均线抵扣价'));
  ok('系统提示词带程序全貌', sys.content.includes('MACRO:cn_cpi') && sys.content.includes('单标的单周期'));
  ok('系统提示词声明原语与 shift', sys.content.includes('"shift":N') || sys.content.includes('shift'));
  ok('系统提示词禁止把 two 当两个条件', sys.content.includes('不要') && sys.content.includes('两个条件'));
  ok('用户消息带标的/周期/价格', user.content.includes('BTCUSDT') && user.content.includes('5m'));
  ok('用户消息带配色与自选', user.content.includes('涨=红') && user.content.includes('ETHUSDT'));
  ok('用户消息带 K 线尾部', user.content.includes('最近 K 线'));
  ok('ctx 里带上图上指标文本', typeof ctx.indicators === 'string' && ctx.indicators.length > 0);
}

/* --------------------------------------------------- 标的一致性兜底 */
{
  const peers = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', '600519.SH'];
  ok('提到别的币 → 补 warning',
    crossSymbolNotes('BTC 大涨时买入 ETH', { symbol: 'BTCUSDT', peers }).length === 1);
  ok('只提当前标的 → 不补',
    crossSymbolNotes('BTC 突破就买', { symbol: 'BTCUSDT', peers }).length === 0);
  ok('当前就是 ETH → 不补',
    crossSymbolNotes('ETH 突破就买', { symbol: 'ETHUSDT', peers }).length === 0);
  ok('提到股票代码 → 补一条',
    crossSymbolNotes('茅台 600519 走强时买 BTC', { symbol: 'BTCUSDT', peers }).length === 1);
  ok('没有自选时安全返回',
    crossSymbolNotes('买入 ETH', { symbol: 'BTCUSDT', peers: [] }).length === 0);
  ok('英文单词里嵌着代号不误报',
    crossSymbolNotes('METHOD 均线策略', { symbol: 'BTCUSDT', peers: ['ETHUSDT'] }).length === 0,
    JSON.stringify(crossSymbolNotes('METHOD 均线策略', { symbol: 'BTCUSDT', peers: ['ETHUSDT'] })));
}

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
