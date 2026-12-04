# dsh-go-codearts

把华为云 CodeArts 的登录态、积分、每日签到搬进 dsh-go 手机 App 的原生界面：
输入框上方一个 **码道** 胶囊、一条积分状态条，加上「码道账号」面板。
**自包含**：内置上游鉴权/签到核心代码，无需在 profile 里另装 `dsh-codearts`。

## 界面

- 胶囊 `码道`：已登录时点开积分面板，未登录时走授权登录
- 状态条：`码道 余 N 积分`，1 分钟刷新
- 面板 `码道账号`：积分、套餐、已用/总量、账号、有效期、今日请求/tokens、今日签到、手动签到、自动签到开关；无调用时显示「今日无调用记录」

签到会真实领取当日 100 积分；自动签到默认开启（引擎在线时每天检查一次，可在面板底部关掉）。

## 安装

从 dsh-go 插件市场安装，或手动放进 `~/.dsh/dsh-go/plugins/` 后重启引擎。
安装后点胶囊 `码道` → 登录一次即可。

## 依赖与署名

运行时核心代码 vendor 自 [dsh-codearts](https://github.com/elegant01/dsh-codearts)（MIT，Copyright © elegant01），
许可证见 `vendor/dsh-codearts/LICENSE`。

MIT © YG
