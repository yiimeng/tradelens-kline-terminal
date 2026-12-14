# Infoway 数据源接入说明

面向维护者：记录本项目的 Infoway 接入点、字段口径、限频策略与已知边界。
代码集中在 `src/js/infoway.js`（取数）与 `src/js/infowayEcon.js`（经济数据视图），
UI 入口在 `src/js/app.js`、节点清单在 `src/js/nodes.js`。

## 1. 覆盖范围

| 市场 | 项目 symbol | Infoway 端点 | 说明 |
|---|---|---|---|
| 加密现货 | `BTCUSDT` | `/crypto/v2/batch_kline` | 只做 REST，无 WS |
| 加密永续 | `BTCUSDT.P` | `/crypto/v2/batch_kline` | Infoway 同样用 `.P` 表示永续 |
| A股 | `600519.SH` / `000001.SZ` | `/stock/v2/batch_kline` | 北交所 `.BJ` 不支持 |
| 港股 | `00700.HK` | `/stock/v2/batch_kline` | 代码自动补足 5 位 |
| 美股 | `AAPL.US` | `/stock/v2/batch_kline` | — |
| 指数 | `SPX.IDX` 等 | `/common/v2/batch_kline` | 只映射已确认的 11 个指数，未知代码直接报错 |
| 宏观代理 | `DXY` / `VIX` / `US500` / `NAS100` / `XAUUSD` / `HSII` | `/common/v2/batch_kline` | 仅用于经济数据看板 |

股票节点的 K 线走 Infoway，**代码联想 / 自选报价仍委托东财**（与同花顺、新浪
美股的既有模式一致），切换数据源不会丢掉搜索和报价。加密节点的搜索复用币安
镜像的全量清单，报价走 Infoway 的批量接口。

**Infoway 没有宏观经济统计接口。** 文档的 basic symbol type 只有
`STOCK_*` / `CRYPTO` / `FOREX` / `FUTURES` / `ENERGY` / `METAL` / `INDICES`，
请求 `type=ECONOMIC` 返回 400。因此：

- 需要 CPI / GDP / 非农等**统计发布值**时，仍用项目原有的 `MACRO:<key>` 标的
  （东财数据中心，搜索框直接输入「CPI / 非农」即可）；
- 经济数据看板（节点菜单或设置里的「经济数据 / 看板」）展示的是**可交易的宏观
  代理指标**，卡片上已明确写「不是官方发布值」，避免把指数行情误读成统计数据。

## 2. 配置

| 项 | 位置 | 说明 |
|---|---|---|
| API Key | 设置 → `Infoway Key`，或左下角节点菜单点 Infoway 行 | 内置了一份试用 Key（`src/js/infoway.js::BUILTIN_KEY`）；本机保存的 Key 优先。清空并保存会写入停用标记，不再回落到内置 Key |
| 套餐 | 设置 → `Infoway 套餐` | Free 1/s、Basic 2/s、Premium 10/s、Pro 20/s；**只影响客户端排队间隔**，真实额度以服务端为准 |
| 申请 / 升级 | 设置里的「申请 API」、节点输入框下方链接、经济数据看板页脚 | 统一跳 `https://infoway.io/en/create-account` |

密钥只放在请求头 `apiKey`，**不进 URL**；主进程 / 浏览器代理都只透传这一个头，
并限制字符集与长度（`electron/main.cjs::extraApiHeaders`、`web/server.mjs`）。

## 3. 字段映射

`/v2/batch_kline` 返回：

```json
{ "ret": 200, "data": [{ "s": "AAPL.US", "respList": [
  { "t": "1795582800", "o": "353.475", "h": "356.750", "l": "345.130", "c": "355.580", "v": "52775187.000" }
]}]}
```

映射为项目统一的 K 线结构（`t` 秒级 UTC，其余 Number）：

| Infoway | 项目 | 处理 |
|---|---|---|
| `t` | `t` | 字符串转整数秒 |
| `o/h/l/c` | 同名字段 | 转数字，非法值整根丢弃 |
| `v` | `v` | 转数字，缺失记 0 |
| `vw` | 不使用 | 是成交额，不是 VWAP |
| `pc` / `pca` | 不使用 | 由前收自行计算，避免两套口径 |

响应是**时间倒序**，解析时统一升序；同一秒重复只保留最后一根。

周期映射：`1m→1, 5m→2, 15m→3, 30m→4, 1h→5, 4h→7, 1d→8, 1w→9, 1M→10, 1Q→11`。
未列出的周期（3m / 6h）直接报错，不做静默回退。

翻页：`timestamp` 是「含」的截止秒，用本页最旧 `t - 1` 继续往前翻；
单标的单次最多 500 根，所以 `PAGE_LIMIT.infoway = 500`。

## 4. 限频、缓存与降级

- **串行队列**：同一时刻只发一个请求，间隔 `1000 / rps + 60ms`；501 / 429 退避
  1.2 秒后重试一次。
- **报价防堆积**：`ifwTickers` 上一轮没结束直接返回空，避免 6 秒定时器把队列堆长。
- **缓存**：实时窗口 10 秒、历史窗口 30 分钟（模块内 LRU，上限 120 条）；
  跨会话的历史仍由 `klcache` 按 `provider:symbol:interval` 落盘。
- **首屏根数**：`firstBars = 500`。免费档 1 次/秒，2500 根要翻 5 页，会撞上
  `klcache` 的 10 秒冷启动上限（表现为「一换源就自动降级」）。
- **无权限记忆**：批量接口只要有一个标的没权限就整批 `ret=514`；报价会退化
  成逐个请求，并把无权限代码记 24 小时，下一轮直接从批量列表剔除。
  换 Key / 换套餐时自动清空。
- **降级**：加密失败按 `binance → binancevision → okx → gate → lbank` 退；
  股票失败退回东财，图表状态条会说明「Infoway 不可用（原因），已切回东方财富」。

错误分类（`ret`，HTTP 常为 200）：

| ret / HTTP | 含义 | 界面文案 |
|---|---|---|
| 401 / 500 `Apikey not exists` | Key 无效 | API Key 无效或未配置 |
| 514 | 套餐无该标的权限 | 当前套餐无该标的权限（514） |
| 501 / 429 | 分钟限频 / 网关限流 | 触发限频，已排队重试 |
| 502 | 当日额度用完 | 当日调用额度已用完 |
| 513 | 分钟线超出套餐历史窗口 | 超出套餐允许的历史区间 |
| 508 | 标的不存在 | 数据源没有这个标的 |

## 5. 经济数据视图

`src/js/infowayEcon.js` 渲染两列卡片：名称 / 代码 / 最新值 / 日涨跌 / 30 日迷你折线。
四种状态分开处理：`ok`、`permission`（套餐未授权）、`key`（未配置）、`empty`。

- 缓存 10 分钟（localStorage `tl.infoway.econ.v1`），刷新按钮会先清缓存再重取；
- 6 个标的逐个请求，免费档约 6~7 秒，状态行实时显示 `已取 n/6`；
- 卡片明确标注「宏观代理指标」，页脚说明不是官方统计发布值。

## 6. 改动文件

新增：

- `src/js/infoway.js` — 端点 / 代码映射 / 限频 / 缓存 / 错误分类 / 经济数据取数
- `src/js/infowayEcon.js` — 经济数据卡片视图
- `test/unit-infoway.mjs` — 41 条离线单测
- `docs/infoway.md` — 本文件

修改：

- `src/js/feed.js` — 注册 `infoway`（加密）与 `infowaystock`（股票）两个 provider，
  `PAGE_LIMIT`、加密降级链、首屏根数
- `src/js/nodes.js` — 加密节点与股票节点各加一行 Infoway（`needsKey` + `keyId`）
- `src/js/app.js` — 密钥编辑器支持多数据源 + 申请链接、套餐设置、经济数据入口、
  首屏根数按 provider 限制、`state` 迁移白名单
- `src/index.html` — CSP 放行 `https://data.infoway.io`
- `src/css/app.css` — 节点申请链接与经济数据卡片样式
- `electron/main.cjs` / `electron/preload.cjs` — 白名单 + 仅透传 `apiKey` 请求头
- `web/server.mjs` / `web/browser-native.js` — 浏览器版同等多透传能力
- `web/public/**` — `node web/sync.mjs` 同步产物

## 7. 已知边界

1. 试用 Key 只放行少数标的（实测 `BTCUSDT` / `AAPL.US` / `600519.SH` / `00700.HK` /
   `US500` / `NAS100` / `HSII` / `XAUUSD` 可用；`ETHUSDT` / `000001.SZ` / `DXY` / `VIX` /
   `US30` / `CN50` / `10Y` 返回 514）。这是账号权限，不是代码问题；换 Key 或升级套餐即可。
2. Infoway 的免费档对分钟 / 小时线只保留 6 个月历史；日线及以上不校验窗口。
3. 只做 REST：免费档 WS 订阅数不够多图同时订阅，故统一走轮询。
4. 港股 / A股的日线时间戳分别是北京零点（16:00 UTC）与美东零点（05:00 UTC），
   与东财口径的「北京零点」不完全一致；图上日期标签相同，跨源缓存不混用
   （缓存键含 provider id）。
5. 复权口径以 Infoway 返回为准（文档未声明是否前复权）。需要精确拆股复权时
   仍建议用东财源；两个源的缓存互不混用，切换不会把口径拼在一张图上。
