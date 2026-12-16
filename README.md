# @local/dsh-session-recall — 会话回溯

> **DSH 0.3.0-rc.2**：两个工具继续通过根 `ctx.tools` 注册，事件日志读取
> （`Session.snapshotEvents` / `eventAt`）在 0.3 下保持兼容。

[![License: OIHS 1.2](https://img.shields.io/badge/license-OIHS_1.2-blue)](LICENSE)
![DSH bundle](https://img.shields.io/badge/DSH-bundle-8a2be2)

给模型两个只读工具，用来在上下文被压缩之后，把「其实还需要、但已经被丢出上下文」的会话内容找回来。

- `session_history_search`：搜索本会话的完整事件日志（也可以不给 `query`，直接列出所有轮次）。
- `session_history_read`：把某一轮完整读出来，按 step 分组，JSON 格式。

包名 `@local/dsh-session-recall`，作为 DSH（DeepSeek Harness）desktop profile 的 Host 级 bundle 安装；不依赖任何第三方包，纯 Node ESM。


## 为什么需要它

DSH 的会话日志是只增不改的：上下文压缩只会追加 `compaction/start|summary|end|prune` 记录，并用 surface 替换把旧节点挤出模型可见的历史——**原始轮次仍然完整留在日志里**。
但日志之前没有面向模型的入口：

- 内置的 `session_search` / `session_event_search` 等工具面向**其他**会话（搜索时还会排除调用者自己），并不解决「本会话刚被压缩掉的那段」；
- `ctx.sessionQuery` 只是 Host 侧的编程接口。

于是模型一旦压缩后需要某个细节（用户很早说过的一句话、自己当时的推理、某个工具返回），就只能猜或者重新问用户。这两个工具直接把日志开放给模型，并且按内容类型可筛选。

## 工具

### `session_history_search`

| 参数 | 说明 |
|---|---|
| `query` | 要查找的字面文本（默认忽略大小写）。**省略时进入大纲模式**：列出轮次行（轮次号、时间、step 数、事件数、首条用户消息、涉及的工具）。 |
| `parts` | 只搜哪些内容类型：`user` `injected` `system` `assistant` `reasoning` `tool_call` `tool_result` `compaction` `other`。默认除 `other` 以外的全部。`user` 只含**人类自己**的输入；`injected` 是 Harness 注入到 user 角色的上下文（goal 轮次、checkpoint、运行时/时间/技能目录提示、队友与子代理消息、后台任务通知、loop-guard）；`system` 是系统提示词与 developer 指令。 |
| `turn_from` / `turn_to` | 只搜/只列指定轮次范围。 |
| `regex` | 把 `query` 当 JavaScript 正则。 |
| `case_sensitive` | 大小写敏感。 |
| `limit` | 命中上限 1..100，默认 20；大纲模式下是返回的轮次行数上限。 |
| `snippet_chars` | 命中位置左右各保留多少字符作为片段，20..2000，默认 160。 |
| `session_id` | 目标会话；缺省为本会话。 |

返回 JSON：`session`（会话概要）、`mode`、`query`、`parts`、`scanned`、`hits[]`（每条含 `turn` `step` `seq` `time` `event` `part` `label` `offset` `snippet`，工具调用/结果还带 `tool`）、`more`（是否因上限提前停止）、`hint`。

大纲模式（不给 `query`）返回 `mode: "outline"` + `turns[]`；长会话不会把几百行一次倒出来：默认只给最新 `limit` 行，并用 `shown: { from, to, of }` 说明覆盖范围，`hint` 提示用 `turn_from`/`turn_to` 换窗口。

查询文本按空白切词，词之间允许任意空白/换行匹配，所以跨行的一段话仍然能命中；片段会压成单行，完整原文请用读工具。

**参数校验**：`parts` 里的非法值、越界的 `limit`/`snippet_chars` 都会直接报错。把**另一个工具**的参数传进来（例如给 `session_history_read` 传 `turn_from`，或给 `session_history_search` 传 `turn`）也会报错并指出正确的参数名，而不是静默忽略后返回一个看起来正常、其实不是你要的结果。其它完全未知的键仍按 Harness 惯例忽略。

### `session_history_read`

| 参数 | 说明 |
|---|---|
| `turn` | 必填。轮次号；负数从最新一轮倒数（`-1` 是最新），`0` 是第一轮之前的会话前奏（权限、沙箱、预设等）。 |
| `parts` | 同搜索；默认除 `other` 以外的全部。 |
| `step` | 只读该轮中的某一个 step。 |
| `seq_from` / `seq_to` | 只读 seq 区间（搜索命中里带 seq）。 |
| `max_text_chars` | 单个文本值最多保留多少字符，默认 20000；更长的会被截断并带显式标记。 |
| `include_stream` | 是否保留 assistant 的 token 流（它只是同一段文本的增量编码，默认丢弃）。 |
| `session_id` | 目标会话；缺省为本会话。 |

返回 JSON：`session`、`turn`、`startedAt`、`endedAt`、`parts`、`steps[{step, events[]}]`、`counts`、`elided`（被 `parts` 过滤掉的各种内容数量）、`filteredByStepOrSeq`（被 step/seq 过滤掉的数量，仅在有值时出现）、`truncatedStrings`、`omitted`（例如被丢弃的 token 流说明）。

每个 `events[]` 条目是 `{seq, time, type, part, data, tool?}`，`data` 就是日志里该事件的原始负载：

- `user/message` → `content`（文本/图片块）、`source`（`kind` 决定它算 `user` 还是 `injected`）、`id`
- `system/message` → `message`（该 step 实际下发的系统提示词）
- `assistant/message` → `message`（`text` / `reasoning` / `tool-call` 块）、`usage`、`source`
- `tool/call` → `callId`、`name`、`arguments`
- `tool/result` → `message`（工具返回内容、`isError`）
- `agent/inbox/spliced` → 注入的上下文（属 `other`）
- `compaction/*` → 压缩开始/摘要/结束/剪枝记录
- 其余事件 → 原样负载

**忠实性约定**：默认只省略两样不承载新信息的东西——assistant 的 token 流（可用 `include_stream` 打开），以及超过 `max_text_chars` 的单个字符串（带截断标记）。`turn/start`、`step/start|end`、`turn/end` 这些纯结构事件不单独列出，它们的信息已经体现在分组、`startedAt`/`endedAt` 里。被 `parts` 排除的内容不会静默消失，`elided` 会给出各类型的数量。

## 权限

- 调用者自己的会话永远可读。
- 读**其他**会话时，要求目标会话 header 的 `cwd` 与调用者完全一致（与内置 session 工具的 workspace 规则一致）；不一致直接报错，不给任何内容。模型无法通过传 id 扩大权限。

## 依赖

- 必需：`tools`。
- 可选：`sessionQuery`（调用时用 `ctx.get('sessionQuery')` 取）。有它时读原始日志（live 优先）；没有时退化为读当前会话的内存日志，且不允许跨会话。

## 实现

- `history.js`：纯函数——轮次切分、事件到可搜索单元、搜索、大纲、整轮读取。不依赖任何 Service，可直接用日志数组做单测。
- `index.js`：两个工具的参数校验、会话授权、日志获取、JSON 输出。

## 安装

```text
plugin_manager action=install_bundle target=<本目录绝对路径>
```

装完后新会话（或本会话的下一次请求）即可看到两个工具；Host 级注册意味着所有预置（standard / cordis / ptc / minimal）都能看到它们。

跑测试：

```powershell
node --test test/session-recall.test.mjs
```

## 许可证

本项目采用 **OH IT'S HiBer'S SHIT 私有许可证（OIHS）版本 1.2**。OIHS 是私有、源码可用的许可证，不是开源许可证，不向公众授予使用许可。

除 OIHS 1.2 明确允许的情形外，任何使用均须取得单独的书面 OIHS-UAL；商业使用须取得明确允许商业使用的 UAL。官方发布的二进制发行文件可无需 UAL 用于非商业用途。贡献受 OIHS-CLA 管辖（参见 https://github.com/HiBer2007/OIHS）。

- 英文正式文本：[LICENSE](LICENSE)
- 中文译本：[LICENSE.CN](LICENSE.CN)

SPDX-License-Identifier: LicenseRef-OIHS-1.2
