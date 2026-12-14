# 分屏共享状态（单一数据源）

分屏 = 两个 `BrowserWindow` = 两个渲染进程。两个进程不可能共享同一个 JS 对象，
所以「单一数据源」在工程上的落地是：**数据只有主进程那一份，窗口都是它的视图**。

## 共享 / 不共享

| 数据 | 归属 | 存放 |
|---|---|---|
| 自选（`watch` 各市场）、贵金属、宏观 | **共享**，主进程唯一副本 | `userData/shared-state.json` |
| 名称表（`tl.nm`） | 共享（只用于列表显示，可丢） | 同上 `names` 段 |
| 策略单（`orders` + `meta`） | **共享**，撮合只有唯一写者 | 同上 `strategy` 段 |
| 标的 / 周期 / 布局 / 主题 / 画线 / 当前策略参数 | **各窗口独立** | 各自 `localStorage`（`tl.state.v4` / `.w2`） |

## 数据流

```
窗口 A ─ state:patch{patch, baseRev} ─▶ 主进程 sharedState
                                          │ rev++ / 原子落盘
                                          └ state:changed{rev, changed, snapshot} ─▶ A + B
窗口 B ─ state:get（启动握手）─────────▶ 主进程
```

- **CAS**：`baseRev` 与当前 `rev` 不一致时返回 `conflict` + 当前快照；窗口先采纳远端，
  再重发**自己那一片**（`watch.<market>` / `metal` / `macro` / `strategy.orders`）。
  按片最后写赢，不会把另一个市场/另一份策略单覆盖掉。
- **回声抑制**：窗口收到 `rev <= 已知 rev` 的广播直接丢弃；应用远端期间 `applying` 标志
  挡住反推。策略面板另有 `applyingRemote`，避免「远端应用 → persistOrders → 又推回去」。
- **首启播种**：共享库 `rev === 0` 时，以主窗口现有自选播种，并把副窗口旧存档
  （`tl.state.v4.w2`）里的标的并进来去重；之后副窗口**不再写自选副本**。
- **离线兜底**：主窗口仍把 `watch/metalWatch` 写进自己的 localStorage 当镜像；
  副窗口不写，避免又变成两份。

## 策略：单写者

两个进程各跑一台引擎会重复成交，所以：

- 主进程用 `win:info` 告诉每个窗口「谁是这个唯一写者」（主窗口优先）；
- 只有写者执行 `advanceMatching()`（撮合/止盈），非写者只改数据、不做推进；
- 任何一侧建单/改单/删单都会 `persistOrders → onOrdersChange → state:patch`，
  写者收到快照后 `applyRemoteOrders()` 再继续推进；
- 主窗口关掉时 `owner:changed` 把写者交给副窗口，不会出现「没人推进」。

## 文件

- `electron/sharedState.cjs`：单一副本（CAS / rev / 原子落盘 / 坏档留 `.bad`）
- `electron/main.cjs`：`state:get` / `state:patch` / `win:info` / `state:changed` / `owner:changed`
- `preload.cjs`：`stateGet` / `statePatch` / `winInfo` / `onStateChanged` / `onOwnerChanged`
- `web/server.mjs` + `web/browser-native.js`：浏览器版复用同一份 `sharedState.cjs`（`/api/state`）
- `src/js/app.js`：`hydrateShared` / `pushShared` / `adoptShared` / `publishWatch` / `publishStrategy`
- `src/js/strategyPanel.js`：`applyRemoteOrders` / `setOwner` / `isOwner`

## 测试

```bash
node test/unit-shared-state.mjs     # 21 条：CAS / 合并 / 落盘 / 坏档
bash test/run-all.sh suite20        # 11 条：双窗口实测（含「副窗口加标的、主窗口同步」）
bash test/run-all.sh suite2         # 断言已反转：副窗口不再保存自选副本
```

`test:probe` / `test:act` 两个 IPC 只在 `TL_EVAL`（回归环境）开放，正常启动返回 403。
