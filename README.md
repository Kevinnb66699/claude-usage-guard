# claude-usage-guard

A Claude Code mod that pauses before the next tool call once your weekly usage reaches a threshold (90% by default) and asks whether to go on, so you never have to interrupt the agent by chatting with it.

一个 Claude Code 的 mod（插件）。当本周用量到达阈值（默认 90%）时，下一次工具调用会先停下来，弹出一个问题问你要不要继续。这样你不用跟 agent 对话去打断它，上下文也不会被污染。

## 要求

- Claude Code v2.1.321 或更新版本。终端、桌面 App 的 Code 标签页和 VS Code 都可以用。
- claude.ai 的 Pro、Max 或 Ultra 订阅。只有这几种订阅的模型响应里才带周用量。
- 如果你用 Team 或 Enterprise 账号登录，或者机器上有组织下发的托管设置，Claude Code 会加载一个内置的防护 mod。这时本 mod 读不到用量，也就不会拦截。

## 安装

在终端里的 Claude Code 会话中输入：

```
/plugin install usage-guard --marketplace Kevinnb66699/claude-usage-guard
```

出现 `Add marketplace?` 时输入 `y`，然后选择安装范围。第一个选项是用户范围，直接回车就行。

也可以直接在 shell 里运行：

```bash
claude plugin install usage-guard --marketplace Kevinnb66699/claude-usage-guard
```

桌面 App 的 Code 标签页里不能用 `/plugin`，可以这样装：点输入框旁边的 **+**，选 **Plugins**，再选 **Add marketplace**，填入 `Kevinnb66699/claude-usage-guard`，然后添加 usage-guard。另外，只要在终端里按用户范围装好，桌面 App 的本地会话也会自动加载它。

## 用法

用量到达阈值后，下一次工具调用会停住，弹出问题框。问题框可以一直开着等你回答，有三个选项：

- **继续，到 X% 前不再问**：放行这次调用。本会话要等用量再涨 5 个百分点，才会再问。
- **本会话不再拦**：把本会话加入白名单。
- **停止**：拒绝这次调用，并结束这一轮。

关掉问题框，或者在 Something else 里自己输入内容，都算停止。如果同一时刻有多个工具调用，只会问一次。你的选择不会进入 Claude 的上下文。

**不回答**：问题框会一直开着，这个会话也就不再消耗额度。到了本周额度重置的时间（问题里会写明具体时间），被拦下的那次工具调用会直接放行，就像你选了"继续"一样。问题框会自己关掉，对话里也不会多出任何消息。前提是会话一直开着；电脑睡眠没关系，醒来后一分钟内就会补上，但不能关机或退出 App。如果你选的是"停止"，重置后不会自动继续。

命令：

- `/usage-guard`：打开面板。面板上显示本周用量、阈值所在的位置、重置时间，以及本会话现在的状态。在面板上可以开关守卫，可以把阈值调高或调低 5 个百分点，可以把本会话或本项目加入、移出白名单，也可以移除已有的白名单目录。
- `/usage-guard off`、`/usage-guard on`：关闭或重新开启守卫，对所有会话生效。关闭时，正被拦着的调用会直接放行：本会话立刻放行，其他会话在一分钟内放行。
- `/usage-guard threshold 85`：直接设定阈值。

这些命令都不会让 Claude 回复，也不会额外请求模型。但命令本身会记进对话记录。如果想完全不留痕迹，就在面板上点按钮。

## 工作方式

- **用量从哪来**：Claude Code 每次请求模型时，响应头里都带着本周用量（`anthropic-ratelimit-unified-7d-utilization`）和重置时间（`anthropic-ratelimit-unified-7d-reset`）。mod 直接从 Claude Code 自己的请求里读这两个值，不额外发请求，也不需要任何凭证。
- **设置存在哪**：阈值、白名单和最新的用量读数，存在这个插件自己的存储里，同一台机器上的所有会话共用。放行（"继续，到 X% 前不再问"）只对当前会话有效，下次每周重置时就失效。
- **哪些会话会拦**：只拦有界面的会话，也就是终端、桌面 App 和 VS Code。`claude -p` 和 Agent SDK 这类没人能回答问题的会话，一律不拦。

## 限制

- 只能管本机上的 Claude Code 会话。claude.ai 网页、手机和其他电脑也在用同一份周额度，这些都管不到。
- mod 依赖的响应头没有公开文档。一旦 Anthropic 改了它，mod 就读不到用量；读不到用量时，mod 不会拦截。
- 只看"所有模型"那一份周额度。某个模型单独的周额度（比如只算 Fable 的那份）不在考虑范围内。

## 卸载

```bash
claude plugin uninstall usage-guard
```

## 开发

```bash
claude plugin validate plugins/usage-guard
```

```bash
claude plugin test plugins/usage-guard
```

## 许可证

[MIT](LICENSE)
