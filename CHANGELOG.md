# 更新记录

## 1.5.4

文档修正：README 里「宿主依赖链接建在 `lib/node_modules`」写错了，实际是插件目录下的
`node_modules` 与 `bridge/node_modules`；补充说明「设置 → 能力」那一栏为什么可能是只读的，
以及可以改用原生面板或网页版修改。功能无变化。

## 1.5.3

面板位置去掉 `plugin`，与市场上已适配的插件保持一致。

`plugin` 是较新 App 才有的协商式位置，插件市场校验用的 schema 里没有它，带它的清单会被判成
「未适配」。现在三个面板的位置是：

- 码道面板：`session.tab` + `features`（对话详情页插件页签、全部功能）
- 自动任务、模型：`features`（全部功能）

功能不变，只是插件详情页里不再单独列出这两个面板。

## 1.5.2

和 `dsh-go-workbuddy` 1.8.2 同源的安全修复：原来给宿主依赖建链接时把整个宿主
`node_modules` 软链进包内，包内跑一次 `npm install` 就会顺着软链把宿主依赖清空。
现在改成逐个包建软链（`dsh-llm`、`dsh-llm-pi-ai`、`dsh-settings`、`schemastery`、
`partial-json`、`undici`），只链具体包目录，宿主本体不会再被误删。

## 1.5.1

和 `dsh-go-workbuddy` 1.8.0 同源的两个可移植性问题，一起修掉。

- **静态 import 早于自愈**：`lib/index.js` 顶上 `import Schema from '@deepseek-ai/schemastery'`
  会被 ESM 提升执行，而建宿主链接的 `__ensureHostDeps()` 排在后面，干净安装时会直接
  `Cannot find package '@deepseek-ai/schemastery'`。改成自愈之后再动态载入，并用 try/catch
  包住，失败时报出可读原因。
- **宿主位置写死**：原来只认 `/opt/dsh/node_modules`、`/opt/dsh-go/node_modules`，装在
  `/usr/lib`、`~/.npm-global`、nvm、snap 等位置就找不到。新增 `lib/host.mjs`，按
  「环境变量 `DSH_HOST_NODE_MODULES` → argv 反推 → `require.resolve` → `/opt` 兜底」
  四级探测，并要求 `@deepseek-ai/dsh-llm` 与 `@earendil-works/pi-ai` 同时存在。
- **宿主缺失时明确报错**，列出已尝试路径并提示设置环境变量，不再静默跳过。

验证：干净安装 + 宿主在 `/opt/dsh`、整份宿主 `node_modules` 换到别的位置，两种场景都能
加载（胶囊 1 · 状态条 1 · 面板 3 · 宿主半侧 5 项）。

## 1.1.0 – 1.5.0

内部迭代，没有在 npm 上发布，不再逐条列出。主要变化：上游服务端整份并入 `lib/core.mjs`、
去掉 `dependencies`、面板内切号与账号状态、今日用量（按天 / 小时 / 账号）、模型开关与
看图开关。

## 1.0.9

- `package.json` 的 `repository` / `author` / `homepage` 改正为 `aploses/dsh-go-codearts`
  （原来错写成 `YG`，仓库 404）。
- 其余与 1.0.8 相同。



## 1.0.8

### 修复

- **今日请求 / 今日 tokens 永远是 0**：账本里每天的用量按账号分在
  `accounts[账号]` 下，面板却去顶层读 `requests` / `totalTokens`（那是很早的旧结构），
  读不到就显示 0。现在读当前账号那一行，**切号后数字会跟着变**。
  实测修复前显示 0、修复后能读到真实值（当天 51 次请求）。
- **柱状图空白**：小时桶原本只记在当天顶层，账号层没有。现在 tracker 给每个账号
  也写自己的 `hours`，图表按当前账号画；老账本没有这个结构时自动退回顶层。
- **账号名显示成一串 id**：本地账号文件里 `userName` / `label` 常为空字符串，
  只能退回显示 id。现在为空时向上游查一次真实用户名（如 `hw018116243360249`）
  并缓存，不重复请求。

### 新增

- **今日获得**：显示签到奖励积分（读上游 claimState 的 amount）。
- **单位**：剩余积分、积分总量、已用、即将过期显示「积分」；今日请求显示「次」；
  today tokens 显示「tokens」。
- **柱状图按账号**：切号后只看当前账号的逐小时消耗。

### 说明

- 「已用」是**套餐累计已用积分**（上游 `package_credit_used`），不是今天用的。
- 为什么不做「今日消耗积分」：华为上游的用量帧只返回 token，不返回每轮扣了多少
  积分。WB 能做是因为腾讯接口直接给了 `credit` 字段，两者上游能力不同。
