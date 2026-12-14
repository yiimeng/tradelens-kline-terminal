# Pine 编辑器（内嵌 TradingView 脚本运行时）

把 TradingView 的 Pine 脚本（`//@version=5` / `v6`）直接粘进来就能跑：不改代码、不需要联网取数，
K 线用当前图表已有的数据喂进去。

## 为什么是这个方案

| 方案 | 兼容性 | 结论 |
|---|---|---|
| **PineTS**（LuxAlgo 开源，AGPL-3.0） | 原生转译 v5/v6，社区脚本基本零改动 | **采用** |
| 自研 Pine 子集解释器 | 只覆盖 `indicator/plot/ta.*` 一小撮，社区脚本大概率报错 | 否掉（做不到「拿过来就能用」） |
| TradingView 官方运行时 | 不对外提供 | 不存在 |

代价与边界：

- **许可证 AGPL-3.0-only**：自用无约束；一旦对外分发二进制，按 AGPL 需提供本项目源码。
- **必须跑在 Node 侧**：PineTS 会把 Pine 转成 JS 再用 `Function` 构造器执行，而渲染进程的 CSP 是
  `script-src 'self'`（没有 `unsafe-eval`）。所以运行时放在 `worker_threads` 里，
  渲染层只通过 IPC 传「源码 + K 线 + 参数」。
- **`request.security` 暂不支持**：没有外部数据提供方时它只会返回 `na`，引擎会补一条明确警告
  （不是静默空图）。二期接 `IProvider` 后可以真支持多周期。

## 文件布局

```
electron/vendor/pinets.min.cjs      PineTS 运行时（单文件自包含，784KB，不引 node_modules）
electron/vendor/PINETS-LICENSE      AGPL-3.0 原文（分发时必须一起带）
electron/pineWorker.cjs             worker：跑脚本 + 压成按 bars 下标对齐的紧凑结果
electron/pineHost.cjs               宿主：单 worker 串行队列、同 key 顶掉旧请求、超时换线程
src/js/pineEngine.js                渲染层：脚本库、动态指标注册、结果→chart 序列适配
src/js/pineEditor.js                底部抽屉 UI：高亮编辑器 + 控制台
test/unit-pine.mjs                  运行时的单元测试（19 条）
test/suite19.js                     端到端（11 条）
```

## 数据契约

渲染层 → worker：

```js
{ key, source, inputs: {'长度': 30}, ticker: 'BTCUSDT', interval: '60',
  bars: { t:[秒], o:[], h:[], l:[], c:[], v:[] } }
```

worker → 渲染层（每项都按 bars 下标对齐）：

```js
{ series:  [{ key, title, kind:'line'|'hist'|'area', values, colors, color, linewidth, hidden }],
  lines:   [{ p, title, color, dash }],                       // hline
  spans:   [{ i1, i2, color }],                               // bgcolor（已压成区间）
  shapes:  [{ i, p, char, color, location, title }],           // plotshape / plotchar
  fills:   [{ a, b, color }],                                 // fill()，a/b 是 series.key
  drawings:{ labels, lines, boxes, tables },                   // label/line/box/table.new
  warnings: [ '…' ],
  meta:    { overlay, inputs: [...], props, strategy, bars, ms } }
```

## 映射到图表（不复用不必要的新类型）

| Pine | chart.js |
|---|---|
| `plot` | `line`（逐点颜色按同色拆段，>80 段退回单色） |
| `plot(style=histogram/columns)` | `hist` |
| `hline` | `levels`（横贯全幅） |
| `bgcolor` | `vbands`（逐根底色，画在 K 线之下） |
| `fill(p1,p2)` | `band` |
| `plotshape` / `plotchar` | `points` |
| `label.new` | `labels` |
| `box.new` | `zones` |
| `table.new` | 暂不渲染（结果已带回，二期做 DOM 浮层） |
| 非水平 `line.new` | 暂不渲染（二期给 chart 加线段类型） |

## 异步模型（与市场宽度同一套路）

`compileIndicator` 的 `compute` 必须同步，所以：

1. `compute` 只读模块级缓存 `results.get(inst.key)`，没有就返回 `[]`；
2. 引擎每 700ms 扫一次已登记图表，发现 `K 线签名 / 参数 / 源码哈希` 变了就发一次请求；
3. 结果回来 → 落缓存 → `chart.refreshIndicators()` → `compute` 这次就有数据了。

**别把指标改成 Promise**，会破坏 `rebuildIndicators` 的同步假设。

## 参数

`input.int/float/bool/string/source` 由 worker 的 `getInputsMeta()` 带回，转成指标的 `def.params`：

- `int/float` → 数字输入框（带 `minval/maxval`）
- `bool` → 关闭/开启下拉（`0/1`，保持数字类型，避免 `'0'` 变成真值）
- `string` 且带 `options` → 下拉；不带 → 文本输入（`type:'text'`，见 `indicators.js` 的参数兜底）
- `source` → 下拉（`close/hl2/hlc3/...`）

参数改动写在指标实例的 `params` 上，引擎按实例 key 分别跑（同一脚本可以在两张图上用不同参数）。

## 策略回测

`strategy(...)` 脚本跑完后，`ctx.strategy.closedtrades` 会被压成
`meta.strategy = { trades:[{i1,i2,p1,p2,side,profit,t1,t2}], perf:{total,netprofit,equity,win,loss,openTrades} }`：

- 图上：最近 40 笔成交各画两段横虚线（入场实线感强一点、出场更细），盈利走涨色、亏损走跌色；
- 控制台：笔数 / 盈-亏笔数 / 净利 / 权益；
- 与右侧策略面板的融合（把 pine 回测塞进「回测」页签的统计表）**尚未接线**，目前只在图表 + 控制台体现。

## 已知限制

1. `request.security` / `security_lower_tf`：只给警告，序列为 `na`。
2. `table.*`、非水平 `line.*`、`polyline.*`：已产出但不画。
3. 输入超过 6000 根时从尾部截断（`pineHost.MAX_BARS`）。
4. 脚本执行 20s 超时会换掉 worker（防止跑飞的脚本拖累后面所有请求）。

## 手工验收

```bash
node test/unit-pine.mjs     # 19 条
bash test/run-all.sh suite19   # 11 条（后台无窗口）
```

界面上：顶栏「指标」→「Pine 编辑器」（或 `⌘⇧P`），粘贴脚本 → `⌘↵` 运行。
