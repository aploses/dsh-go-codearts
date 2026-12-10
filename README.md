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

## 安装

在 dsh-go App 的插件市场里搜码道，点安装就行；也可以用命令行：

```sh
dsh plugin --profile web add dsh-go-codearts
```

**一个包带齐，不用另外装任何东西。** 上游 CodeArts 服务端（`lib/core.mjs`）、网页设置卡、
手机原生面板全部在这一个包里，`dependencies` 是空的，安装时不会从 npm 下载别的包。

装完重启引擎，输入框上方就会出现码道胶囊。

## 依赖说明

不需要你做任何事，这一节只是解释为什么「装一个包就够」。

插件用到的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-llm-pi-ai`、
`@deepseek-ai/dsh-settings`、`@deepseek-ai/schemastery`、`partial-json`、`undici`
这几项，**DSH 本身就带着**。插件只是在加载时把它们链接过来用，不会下载、不会改动宿主的
文件，也不会影响其他插件。

## 登录

插件不保存密码，只调用 provider 的登录流程；凭据由 `dsh-codearts` 写到
`~/.dsh/.codearts-accounts.json`。多账号切换在面板里点「切号」，会把选中的号置顶
并重载 provider，让聊天和积分面板用同一个号。

## 卸载

```sh
dsh plugin --profile web remove dsh-go-codearts
```

## 代码归属

本插件（作者 aploses，MIT）：

| 文件 | 作用 |
| --- | --- |
| `lib/index.js` | 手机原生界面：积分胶囊、签到胶囊、三个面板、切号 |
| `lib/host.mjs` | 宿主依赖探测与按包链接 |
| `cordis.patch.yml` | entry 声明 |

上游 CodeArts 服务端（作者华为，MIT）：
`lib/core.mjs`、`lib/models-*.mjs`、`lib/version-*.mjs` 等取自 `dsh-codearts` 1.4.17，
已直接并入本包，不再有单独的 vendor 目录，因此**安装时不需要额外下载上游包**。
模型调用、OAuth 登录、积分接口、签到、模型目录都由这部分提供；本插件只负责把它们接到
手机原生界面里。相对上游的人为改动：`version-*.mjs` 里加了按账号记录逐小时用量的
`accountHoursOf`，让柱状图能按账号分开画。


<details>
<summary>如果这个项目帮到你了（非必须）</summary>

可以请我喝杯咖啡 ☕

<img src="./docs/wechat-donate.png" alt="微信收款码" width="240">

</details>
