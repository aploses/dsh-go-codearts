# 更新记录


## 1.6.7

适配 **dsh 0.3.0-rc.1**（App 升级后插件全部失效的问题）。

- `engines.dsh` 从 `>=0.2.1-rc.2 <0.3.0-0` 放宽为 `>=0.2.1-rc.2 <0.4.0-0`：
  旧范围明确排除 0.3.x，引擎因此跳过插件，所有功能消失。
- 实测 0.3.0-rc.1 下检查器通过、`dsh --dump-config` exit 0、插件不再被跳过。

## 1.6.6

- 随包附上上游 `dsh-codearts` 的 MIT 许可全文（`LICENSE-UPSTREAM`）与第三方声明
  （`THIRD_PARTY_NOTICES`）；README 里把上游作者更正为 `elegant01`（原写「华为」不准确）。

## 1.6.5

- README 增加免责声明：非官方第三方工具、账号风险、凭据本地存储与无担保条款。
- CHANGELOG 版本段按从新到旧重新排序。

## 1.6.4

修面板「开关点了没反应 / 提示已关闭但文字还是已启用」。

根因：`toggle-model` 和自动签到开关写完后返回 `refresh: true`，App 会重新读
`describe()`，而它有快照延迟——拿到的是写入前的旧值，于是界面闪回原样。现在改成
写完直接按新值在本地重算列表并 `patch`，不再重读。

同时给模型列表加了 60 秒缓存：之前每点一下都去问上游，网络慢时会转圈卡住。
点「刷新」会清缓存强制重取。

## 1.6.3

和 WB 一样加了**登录失效提醒**：账号被标 stale（1.6.2 修复的那种 token 被抢用）、
本机 token 已过期、或上游回报凭据无效时，积分面板会显示醒目的红色提示
「登录已失效，请退出账号后重新登录」，积分胶囊的副标题也改成同样的引导，
不再只显示含糊的「— / 取不到」。正常账号和暂时没读到数据不会误报。

## 1.6.2

修「勾了保活账号还是过期」：根因是**插件进程与 keeper 守护进程抢同一个一次性 refresh_token**。

- 引擎内 `keepAlive()` 撞上 `STS5.1806 / refresh token has been used` 时，原来不读磁盘、
  直接拿旧 token 反复撞上游，最后把号标成 stale。现在与 `resolve()`/`forceRefresh()` 对齐：
  撞上 used 先 `reloadIfPeerAdvanced()` 读回 keeper 刚写盘的新 token 再重试，确实耗尽才标 stale。
- 注意：本修复防止**未来**被抢死；已经 stale 的账号仍需重新登录一次（refresh token 已作废，无法自愈）。

## 1.6.1

同步到 npm 当前主线版本（上一版 1.5.4 已被占用）。代码内容与 1.5.4 相同：
自动任务改为一次批量 mutate，修「点了没反应」；上游 core 没有思考深度/看图模型配置，
这两项只能在网页版调整。

## 1.6.0

- 删掉主面板底部的「开启自动签到」区块（自动签到改在「自动任务」面板里管理）。
- 面板底部说明文字改为「详细参数（诊断、SDK等）请回到 网页版「我的→设置→ 码道」修改——原生界面不支持该格式。」

## 1.5.9

- 手机原生「码道账号」面板底部新增「鼓励一下 ★」按钮，点了在浏览器打开本插件仓库
  `aploses/dsh-go-codearts`。

## 1.5.8

1.5.7 发布时上传到了未完成的构建（切号仍报 `buildPatch is not defined`、且缺
`prompt=login`）。这一版补上真正的修复，内容以 1.5.7 CHANGELOG 描述为准：

- 切号改用 `refresh: true`（不再调用不存在的 `buildPatch()`）
- provider `pinnedIds()` 每次从磁盘重读，切号免重启、不再「插件停用」
- 登录成功后把新号设为唯一置顶
- 授权 URL 加 `prompt=login`，避免加账号被静默登回旧号

## 1.5.7

修切换账号时「插件停用」，以及新增账号后仍登录旧账号的问题。这两个问题同源。

### 根因

provider 的账号 store 用 `loaded()` 缓存账号文件：

```js
async loaded() { this._loading ??= this.load(); return this._loading; }
```

面板在**另一个 Store 实例**里改 `pinned`、写文件，provider 里那个实例一直读缓存，看不到
变化。1.5.2–1.5.6 用 `fiber.restart()` 强制重载 provider 来解决，但 provider 和面板挂在
**同一个 entry**（`dsh-go-codearts`）上——重启 provider 就是重启插件自己，registration
被换掉，面板立刻显示「插件停用」，然后回退到旧账号。

### 修复（照搬 WorkBuddy 的思路）

WB 切号没这个问题，是因为它把账号写进 provider 的**实时配置**（`accounts.cn` 是 volatile
字段），provider 每条请求都读，天然生效，从不重启。

码道没有这个字段，但它有 `store.reloadFromDisk()`：

- **provider 侧**：`pinnedIds()` 每次调用先 `reloadFromDisk()`——provider 每次选号都从
  磁盘重读，等价于 WB 的实时读。该方法只读本地文件、无网络，很轻量。
- **面板侧**：切号删掉 `fiber.restart()`，只写 `pinned` 到文件，下一条请求自然用新号。
- **登录侧**：`upsertFromOAuth` 之后把新号设为唯一置顶，否则旧号还 pinned 着，
  会出现「登录了新号却仍是旧号」。
- **加账号**：授权 URL 加 `prompt=login`，强制授权页重新走登录/选号，避免浏览器
  留着华为云会话时点「加账号」被静默自动通过、直接登回旧号。（是否生效取决于华为云
  是否识别该参数，不识别时行为同前、无害。）

实测：面板写文件后，provider 的原 store 实例立即读到新 pinned，无需重启。

## 1.5.6

修切换账号时「插件找不到」然后面板跳回上一个账号的问题。

### 原因

provider 的账号 store 是**加载一次就缓存**的：

```js
async loaded() {
  this._loading ??= this.load();
  return this._loading;
}
```

面板切号时新建一个 Store 实例把 `pinned` 写进文件，provider 里那个实例感知不到，所以必须
重载 provider 让它重建 store 重读账号文档 —— 这一步本身是对的，不能省。

但重载会换掉插件的 registration（`stamp` 与 `token` 都变）。而这次 action 的 `origin` 是
开始时捕获的，路由层的 `isCurrent()` 比对 `stamp`/`token` 后判定调用已失效，直接
`rejectStale`，App 于是丢掉返回结果、报「插件找不到」，面板回退到上一个账号。

### 修复

把 provider 重载从 action 的 await 链里挪到**返回之后**异步执行：

```js
setTimeout(reload, 0)
return { toast: '已切换账号' }
```

先让这次调用正常结束（registration 仍然有效），再重载 provider。`setPinned` 与重载逻辑
本身一行没删。

## 1.5.5

README 修正与简化：

- 「依赖」一节原来写着「provider 是 `dependencies`，pnpm 会一起装」——这是旧的架构描述，
  上游服务端早已并入 `lib/core.mjs`，`dependencies` 是空的。改成事实描述。
- 新增「不需要另外装任何东西」的说明，把宿主包由 DSH 自带这件事讲清楚。

功能无变化。

## 1.5.4

- 修「自动任务点了没反应」：原来 6 个字段串行写，每写一个都重新 `describe()` + `mutate()`
  并校验 revision，慢且容易冲突。现在一次 `mutate` 批量写完。
- 说明：码道上游 core 没有「思考深度 / 看图模型」的配置字段，这两项只能在网页版调整，
  原生模型面板不提供（写了也会被配置校验拒绝）。

## 1.5.3

- **设置能力页补中文说明**：14 个字段（`enabledModels`、`contextWindowOverrides`、
  `maxTokensOverrides`、`maxConcurrentPerAccount`、`maxConcurrentOverrides`、`retryPolicy`、
  `showCreditDock`、`showQueueDock`、`showSidebarPanel`、`showSettingsEntry`、
  `showModelDetailDock`、`autoClaim`、`keepAliveDaemon`、`queueWaitUntilReady`）
  全部换成中文描述，和网页版设置卡是同一份配置。
- 主面板「退出账号」下面新增「设置」按钮，直达「设置 › 能力 › 插件 › CodeArts」。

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
