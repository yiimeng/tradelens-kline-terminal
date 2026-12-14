# AI 策略接入（本机 magpie）

自然语言 → 本机大模型 → 结构化策略规格 → 校验 → 注册进策略模块 → 图上标注关键点位。

## 1. 为什么不「执行模型生成的 JS」

渲染层 CSP 为 `script-src 'self' app:`，`eval` / `new Function` 本来就被禁；即便放开，
执行一段随机生成的代码等于把资金与本机数据交给一次不可复现的输出。

因此模型只产出一份**白名单 JSON 规格**（指标 / 算子 / 参数 / 风控），
由 `aiSpec.js` 编译成状态机。对外表现等价于「生成了可执行策略代码」，
但可审计、可复现、不可注入。面板里展示的「规则文本」就是这份规格的自然语言渲染。

## 2. 改动的模块

| 文件 | 改动 |
| --- | --- |
| `src/js/aiSpec.js` | **新增**。规格校验、指标库、条件编译、`runRuleStrategy`、关键点位、模型输出解析 |
| `src/js/aiStrategy.js` | **新增**。提示词、模型调用（IPC / 浏览器代理）、重试、持久化、注册 |
| `src/js/strategies.js` | 新增 `registerStrategy` / `unregisterStrategy`（运行时注册 AI 策略） |
| `src/js/strategyPanel.js` | 新增「AI 策略」区块、AI 下拉项、参数与理由展示、点位下发 |
| `src/js/chart.js` | 新增 `setAiLevels()` 与 `_drawAiLevels()`；A 键值域包含点位 |
| `src/js/app.js` | `#vsplit` 拖动改列宽 + 记忆；暴露 `tradelens.ai.install` 供测试 |
| `src/index.html` | 新增 `#vsplit`；CSP 放行 `http://127.0.0.1:3425` |
| `src/css/app.css` | 分隔条样式、`sp-ai-*` 样式 |
| `electron/main.cjs` | 新增 `llm:chat` IPC（只允许 loopback，180s 超时） |
| `electron/preload.cjs` | 暴露 `window.native.llmChat` |
| `web/server.mjs` | 新增 `/api/llm` 同源代理（浏览器版） |
| `web/browser-native.js` | `llmChat` 走 `/api/llm` |
| `src/js/aiCatalog.js` | **新增**。程序能力清单：指标语义 + 可回测性 + 市场/周期/边界 + 图上指标 |
| `test/unit-ai-spec.mjs` | 68 条：校验 / 编译 / 引擎口径 / shift / TWO 三色 / 点位 / JSON 解析 |
| `test/unit-ai-prompt.mjs` | 38 条：清单完整性 / 全貌 / 提示词组装 / 跨标的兜底 |
| `test/suite18.js` | 19 条：分隔条拖拽 + AI 规格落地到图上 + 区块显隐 |

## 3. 接口约定

### 3.1 模型调用（桌面：IPC）

```js
window.native.llmChat({
  mode: 'chat' | 'models',
  base: 'http://127.0.0.1:3425/v1',   // 只接受 loopback，其它一律回落默认值
  model: 'auto/deepseek-v4.1-flash',
  messages: [{ role: 'system'|'user'|'assistant', content: '...' }],
  temperature: 0.2,
  max_tokens: 2400,
  response_format: { type: 'json_object' },   // 网关不认时自动重试去掉
})
// 返回（与 net:get 同构）
{ ok: boolean, status: number, body: string }   // body = OpenAI 兼容响应原文
```

浏览器版：`POST /api/llm`，payload 与返回值完全相同；`server.mjs` 固定转发到
`http://127.0.0.1:3425/v1`，不接受前端指定的 URL。

### 3.2 模型输出（策略规格）

```json
{
  "name": "双均线趋势",
  "type": "trend|mean_reversion|breakout|grid|dca|momentum|other",
  "engine": "rules|ladder",
  "side": "long",
  "timeframe": "1h",
  "confidence": 0.78,
  "summary": "一句话",
  "reasoning": "意图判断 + 参数依据",
  "params": [
    { "key": "fast", "label": "快线周期", "value": 20, "min": 2, "max": 200,
      "step": 1, "unit": "", "reason": "为什么取 20" }
  ],
  "entry": { "all": [ { "left": { "ind": "ema", "lenParam": "fast" },
                        "op": "crossUp",
                        "right": { "ind": "ema", "lenParam": "slow" } } ] },
  "exit": { "stopLossPct": 2, "takeProfitPct": 6, "trailPct": 0,
            "signal": { "any": [] } },
  "sizing": { "amount": 1000 },
  "levels": { "support": [], "resistance": [] }
}
```

- `engine: "ladder"` 时不写 `entry/exit/sizing`，`params` 必须是马丁格尔的 8 个键，
  直接复用已对拍的 `runMartingale`。
- `params` 里的周期用 `lenParam` 引用，用户改参数会真的改变指标（不再是死数字）。
- 引擎优先读参数表中的 `orderAmount / stopLossPct / takeProfitPct / trailPct / feePct / cooldown`，
  缺失时回落到 `sizing` / `exit`，再缺失由 `validateSpec` 补齐默认值。

### 3.3 指标与算子白名单

| 指标 | 参数 | 对应程序内指标 |
| --- | --- | --- |
| `close` `open` `high` `low` `volume` `hlc3` | 无 | K 线字段 / 典型价 |
| `const` | `value` | 常数阈值 |
| `sma` `ema` `rma` | `len` | MA / EMA / CHN-RMA |
| `rsi` `atr` `hh` `ll` | `len` | RSI / ATR / 摆动高低 |
| `boll_up` `boll_mid` `boll_dn` | `len`、`k` | BOLL |
| `macd_dif` `macd_dea` | `fast`、`slow`、`signal` | MACD |
| `kdj_k` `kdj_d` `kdj_j` | `len`、`smoothK`、`smoothD` | KDJ |
| `cci` `wpr` | `len` | （副图通用） |
| `obv` `vwap` | 无 | VOL / VWAP |

- **`shift`**：每个操作数可加 `"shift":N`，读 N 根之前的值。TWO 的「20 根前收盘」就靠它：
  `{"ind":"close","shift":20}`。
- 算子：`>` `<` `>=` `<=` `crossUp` `crossDown`。
- 条件组：`{all:[...]}` / `{any:[...]}`，最多 3 层、单组 ≤ 6 条。

### 3.4 程序能力清单（`src/js/aiCatalog.js`）

模型不知道程序里有什么，就会把「two 指标」理解成「两个条件」。所以每次生成都把两份清单塞进系统提示词：

1. **指标清单**：从 `INDICATORS` 注册表实时生成 27 个指标的名称、参数、语义，
   并标注可回测性：`✅ 可直接用` / `✅ 需组合表达` / `⚠️ 只能近似` / `❌ 无法回测`。
   - TWO 的 K 线三色写成可直接翻译的条件：
     强多 = `close > ema(20)` 且 `close > sma(20)` 且 `close > close[shift 20]`；强空把三个 `>` 改成 `<`。
   - VRVP / VIX / FNG / AHR999 / BREADTH / MAXPAIN / CBPI / HYPERLIQ / SMC 几何标注标 ❌，
     要求模型在 `warnings` 里说明「仅用于显示」并给替代方案，而不是硬编一个假条件。
2. **程序全貌**：支持的市场与代码写法（`BTCUSDT` / `BTCUSDT.P` / `600519.SH` / `00700.HK` /
   `AAPL.US` / `000001.IDX` / `GC00Y.MT` / `EURUSD.FX` / `MACRO:cn_cpi`）、周期、
   K 线字段与复权口径、成交口径，以及「单标的单周期」的回测边界。

运行期还会注入：当前标的 / 周期 / 最新价 / 涨跌配色 / **图上已添加的指标及其实际参数** / 自选列表。
这样用户说「用我图上的 MACD」时，模型会照抄图上的 12/26/9，而不是另编一套。

**跨标的兜底**（确定性，不依赖模型自觉）：`crossSymbolNotes()` 用自选里的真实代码做词边界匹配，
用户说的是 ETH、图表是 BTCUSDT 时自动补一条 warning「用户提到 ETH，但回测按当前图表标的 BTCUSDT 执行」。

## 4. 核心数据结构

### 4.1 回测输出（与马丁格尔完全同构）

```js
{
  id, params,
  marks: [{ i, t, type:'buy'|'sell', price, layer, cycle, amount, qty, avg, pnl, roi, label }],
  cycles: [{ cycle, start, end, layers, cost, avg, price, pnl, roi, duration, result }],
  equity: number[],                  // 与 bars 等长
  openCycle: object|null,
  stats: { bars, barsUsed, startTime, cycles, wins, losses, winRate, realizedPnl,
           invested, fees, roi, maxDrawdown, maxDrawdownPct, maxLayers,
           buyCount, sellCount, openLayers, openCost, openAvg, openPnl }
}
```

因为契约一致，面板的统计卡 / 成交列表 / 图表绘制完全复用，没有第二套渲染。

### 4.2 关键点位

```js
chart.setAiLevels([
  { kind: 'entry'|'exit'|'stop'|'target'|'support'|'resistance',
    price: number, label: '止损 -2%' }
])
```

- 入场参照价取**当前持仓均价**（空仓则取最近一笔买点）；若它离现价超过 25%（说明那笔
  成交已经很久、行情换了一段），退回最新收盘价 —— 否则止损/止盈会被画到几十个百分点外，
  还会把价格轴整个拉扁；
- 止损 / 止盈 = 入场价 ×(1 ∓ 幅度)；
- 支撑 / 阻力取最近 120 根的分形摆动高低点（各 2 个，彼此至少差 0.8%），模型给的绝对价
  只在现价 ±25% 内且不与摆动点重合时采用；
- 渲染层记录 `chart._aiLevelMarks`，供测试断言「确实画了哪几条、在什么价位」。
- 颜色：入场蓝、出场灰、止损＝跌色、止盈＝涨色（跟随 `chart.colors`，即 cn 涨红跌绿）。

### 4.3 AI 策略定义（注册进 `STRATEGIES`）

```js
{ id: 'ai:<hash>', name, short, desc, params: [{key,label,def,min,max,step,unit,hint}],
  run(bars, params, opts), ai: true, spec }
```

持久化：`localStorage['tl.ai.strategies']`（最多 12 条，只存 JSON 不存函数），
启动时 `hydrateAiStrategies()` 重新校验并注册；校验规则收严后旧数据自动淘汰。
最近一次解析结果存 `localStorage['tl.ai.last']`，模型地址存 `localStorage['tl.ai.cfg']`。

## 5. 校验与重试

1. 抠 JSON（剥 ```` ```json ```` 围栏、前后解释文字、容忍尾逗号与中文引号）；
2. `validateSpec` 逐项校验：引擎 / 类型 / 参数范围 / 指标白名单 / 算子 / 嵌套深度 /
   风控区间 / 盈亏比提示；
3. 失败时把**具体错误列表**回灌给模型，要求重出完整 JSON（只重试 1 次）；
4. 仍失败则拒绝加载，面板显示第一条错误，不注册任何东西。

## 6. 界面结构：AI 与「当前策略」的关系

心智模型定死：**AI 是生成器，下拉框是唯一权威**。

- AI 卡片副标题写明「生成后自动替换下方「当前策略」」，下拉框标题也从「策略类型」改为「当前策略」，
  避免出现「卡片说 A、下拉说 B」的双头。
- 回测页：AI 卡片（浅底 + 描边）→ 当前策略 → 参数 → 回测范围 → 结果。
  输入框 2 行自适应（46~120px），标题右侧是「接口」入口，按钮行右侧常驻「本机模型 · 约 10 秒」。
- 创建页：AI 编辑器整体收起，只留一条虚线入口「AI 策略仅用于回测 · 去回测生成 →」；
  若当前选中的正是 AI 策略，给琥珀色提示条「仅支持回测，不能建单」+「去回测」，
  创建按钮禁用并显示「AI 策略不能建单」，占用资金显示「不适用」（不写误导性的「— USDT」）。
- 实盘页：两者都不出现。
- 策略说明默认 2 行（点一下展开），参数行高 28px，小窗口下一屏能看全资金 / 风控 / 执行三组。
- 回测范围：`开始时间` 是用户的请求，`首根参与 K 线` 由数据决定，两者可能不同。当请求早于图表
  现有数据时，提示行变琥珀色并写明「5m 最早只到 2026/11/13 16:15（共 6000 根）· 向左拖动可加载更早
  历史」，同时提供「对齐到最早一根」；两处时间统一 `YYYY/MM/DD HH:mm`，不再一个带秒一个不带。

## 7. 边界

- 只支持做多；模型给 `short` 时降级为 `long` 并给出 warning。
- AI 策略**仅用于回测与标注**：创建页会明确拒绝生成实盘单，因为规则引擎是
  「单仓信号式」，与模拟盘的分批挂单撮合不是同一套状态机，硬接会得到口径错误的单子。
- 引擎按根内 `high/low` 判止损止盈，成交价取挂单价；跳空按开盘价，同根同时触发止损优先。
- 模型不参与计算支撑阻力价格，点位由本地行情推导，避免「模型报一个和标的无关的价格」。
