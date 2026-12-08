# dsh-go-codearts

dsh-go 手机原生界面里的华为云 CodeArts 入口：输入框上方一条积分胶囊、一个签到胶囊，
加上「码道账号」原生面板。数据全部来自本机已登录的 CodeArts 账号。

## 为什么要有它

`dsh-codearts` 本体是给 Harness 网页版用的：设置卡片是 web 组件，Flutter 界面里看不到。
所以这个插件做两件事：

1. 把 `dsh-codearts` 作为 provider 带进来（模型列表、登录、积分接口都在它里面）。
2. `lib/index.js` 把账号状态、积分、签到做成原生胶囊和面板。

## 界面

| 位置 | 内容 |
| --- | --- |
| 输入框上方胶囊 | `码道`（检查登录态，没登录就发起登录） |
| 输入框上方状态条 | 积分余量，定时刷新 |
| 面板「码道账号」 | 积分、账号列表、今日用量、签到、切号 |

面板出现在对话详情页「插件」页签和「全部功能」。

## 依赖

装这一个包就够，不需要另外装 `dsh-codearts`：

```sh
dsh plugin --profile web add dsh-go-codearts
```

provider（`dsh-codearts`）是 `dependencies`，pnpm 会一起装下来。它依赖的
`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-settings` 等是**宿主提供的 peer**，装包时
不会被安装到 provider 自己的目录里，所以本插件在加载阶段会自动补一条指向宿主
`node_modules` 的链接；补过就跳过，pnpm 重装后会再补。

宿主位置自动探测，不需要写死：优先环境变量 `DSH_HOST_NODE_MODULES`，其次从进程 `argv`
里的宿主主模块路径逐层向上找，再次用 `require.resolve('@deepseek-ai/dsh-llm')` 反查，
最后才回退到 `/opt/dsh/node_modules`、`/opt/dsh-go/node_modules`。装在 nvm、`~/.npm-global`、
`/usr/lib` 等任意位置都可以；探测不到时会直接报错并提示设置 `DSH_HOST_NODE_MODULES`。

升级请用 `dsh plugin --profile web add dsh-go-codearts`，不要在插件目录里直接跑
`npm install`（包内 node_modules 只是指向宿主依赖的软链，会被 npm 清理掉）。

**关于「设置 → 能力」里那一栏只读**：那是引擎侧配置页，能不能改由 App 环境决定（需要宿主
提供 `dshGoAsyncChange` 能力），有时会整机所有插件都显示「引擎设置是只读的」。不影响插件
本身——签到、切号、模型开关、自动任务都能在手机原生面板里直接改，完整表单也可以走网页版
`http://127.0.0.1:3080` → 设置 → 能力。

## 登录

插件不保存密码，只调用 provider 的登录流程；凭据由 `dsh-codearts` 写到
`~/.dsh/.codearts-accounts.json`。多账号切换在面板里点「切号」，会把选中的号置顶
并重载 provider，让聊天和积分面板用同一个号。

## 卸载

```sh
dsh plugin --profile web remove dsh-go-codearts
```

## 代码归属

**本插件自己写的**（作者 aploses，MIT）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `lib/index.js` | 约 600 | 手机原生界面：积分胶囊、签到胶囊、码道面板 |
| `cordis.patch.yml` | 21 | entry 声明 |

**随包自带的 vendor 副本**（上游 `dsh-codearts`，MIT）

`vendor/dsh-codearts/` 是 `dsh-codearts` 1.4.17 的完整副本，约 20 万行。华为云 CodeArts
的**模型调用、OAuth 登录、积分接口、签到、模型目录**全部由它提供 —— 本插件不实现这些
能力，只负责在手机界面里把它们呈现出来。

副本人为改动只有一处：`lib/version-*.mjs` 里加了按账号记录逐小时用量的
`accountHoursOf`，让柱状图能按账号分开画，其余代码与上游一致。

**风险提示**

核心能力依赖上游代码。如果上游停止维护或出现不兼容更新，本插件会受影响；那时需要
同步升级 vendor 副本（注意 `lib/client/` 目录、`package.json` 的 `exports "./client"`
和 `dsh.client` 声明必须完整）。
