# 开发切片

HC-1 已经在 `main` 上。后面的切片沿着 [产品](product.md) 和 [架构](architecture.md) 里留好的位置做。每一片开始前先读那两篇里对应的约束；不要为了这一片新造会话、消息或运行状态。

做完一片，用 `pnpm typecheck`，并且保持 `pnpm --filter @harbor/api check` 通过：同一个 `clientId` 发两次，仍然只有一条用户消息。

## HC-1 单人聊天

已完成。范围是一个人、一个 OpenCode 进程、页面开着时能看到文本增量。

- 工作区、聊天、三栏界面、agent 和模型切换、停止。
- 发送幂等、`steer` 与 `queue`。
- 运行状态写入 `chats`，增量经内存总线和 WebSocket 推给当前订阅者。
- 一轮结束时从最新助手消息回填 agent 和模型。
- 验收脚本覆盖健康检查、创建、重复发送、停止后回到 `idle`。

明确没做：登录、任务、设置界面、`needs_you`、断线补帧、diff、子聊天、多人。

## HC-2 合上页面再打开，接上同一轮

已完成。执行仍然不跟着页面走。这一片补的是断线期间的增量。

- 总线每一帧有单调递增的 `seq`。WebSocket hello 的 `afterSeq` 会补上还留在内存里的帧。
- 序号接不上时发 `gap`。页面重新拉 `GET /api/chats/:id/messages`，不以补帧作为转录的来源。
- `GET /api/chats/:id` 的 `pending` 是已接受、还没出现在消息列表里的 `queue` 发送。记录仍在 `prompt_accepts`，正文不另存。

不靠轮询代替 WebSocket，也不把 delta 写进 Postgres。

## HC-3 等你确认

已完成。`needs_you` 由 OpenCode 的许可和提问写上。

- `permission.asked` 写成 `needs_you`，`wait_kind=permission`。`permission.replied` 之后，如果没有别的许可或提问，回到 `running`。
- 提问是 `metadata.kind` 为 `question` 的 form。`form.created` 写成 `wait_kind=question`。`form.replied` 或 `form.cancelled` 之后同样回到 `running`，除非还有别的等待。其他 form 不改变运行状态。
- 决定的正文留在 OpenCode。Harbor 只在 `chats.wait_kind` 记下类别。列表和右栏显示「等待许可」或「等待回答」；右栏再向 OpenCode 读当前这一条，提交走 `POST /api/chats/:id/decisions`，不落库。
- 等待时发送仍是默认 steer，也可以 queue，不另开聊天，也不把 `needs_you` 清掉。停止会先拒绝未处理的许可、取消提问，再走原来的 interrupted。
- 一轮结束仍是 succeeded、failed、interrupted。OpenCode 不在时，`needs_you` 和 idle、running 一样变成 `unavailable`。

## HC-4 任务

已完成。任务是人在工作台里跟踪的一件事，不是第二个 agent 循环。

- `tasks` 指向一个工作区和一条聊天，一条聊天最多一行。`completed_at` 和 `cancelled_at` 至多一个有值，表示人把它标成完成或取消，也可以重新打开。没有与 `idle`、`running`、`needs_you`、`failed` 平行的执行状态。
- 进度读那条聊天的 `run_state` 和 `wait_kind`。左栏在聊天跑着、页面换到别的聊天之后仍然列出任务。
- 右栏「这一轮」继续显示当前聊天的实时工具。刷新后这一轮的工具从消息里的 tool part 读名字和状态，不把参数写进任务表。

## HC-5 设置

已完成。`settings` 的主键仍是 `(scope, scope_id, key)`，`scope` 只有 `user` 和 `workspace`。

- 读写只经过文档里的 key。值是 jsonb，形状写在架构里，调用处不接受任意 JSON。
- `transcript.reasoning` 属于 `user`，`{ "open": boolean }`。只有本人能读写。为 true 时思考过程默认展开。
- `header.note` 属于 `workspace`，`{ "text": string }`。只有 `owner` 能改。`editor` 和 `viewer` 能读，因为它出现在工作区名称旁边。
- 没有按别人的用户 id 读取 user scope 的接口。模型供应商的密钥不进这张表；设置页只说明去 OpenCode 配置。

## HC-6 多人

已完成。当前用户来自登录，不再写死 `DEV_USER_ID`。

- 登录按邮箱认出 `users` 里的人，没有就建一行。不另做会话表，也不存口令。
- `requireMember` 仍用 404 隐藏不属于你的工作区，`viewer` 的写操作仍是 403。邀请、改角色和移出只改 `members`，只有 `owner` 能改，且至少留下一个 `owner`。
- `prompt_accepts.actor_id` 记这次发送的登录用户。转录用这个人和 OpenCode metadata 里的 `actorId` 标出发送者，正文不进 Harbor。
- 同一个工作区的两个人订阅同一条聊天时，沿用现有 WebSocket 和进程内总线。没有为了协同再拆一个 OpenCode 进程。

## HC-7 子聊天

已完成。`chats.parent_chat_id` 表示 OpenCode 用 `parentID` 拉起的子 session。不新造会话、消息或运行状态。

- `session.created` 带 `parentID`，且父 session 已有聊天行时，插入子聊天。同一 `opencode_session_id` 只建一行。断线期间错过的子 session，在 `server.connected` 时按已有聊天补上。
- 不建行：没有 `parentID` 的 session、`session.forked`（OpenCode 里分叉的 `parent_id` 为空）、父 session 还没有 Harbor 行的孩子。
- `session.archived` / `session.unarchived` 只改这一条的 `archived_at`，不改 `run_state`，也不级联子聊天。默认列表不把已归档聊天的子孙提升成根。
- `session.deleted` 删掉对应聊天行。OpenCode 删除父 session 时会递归删除子 session；`parent_chat_id` 级联删掉子聊天行。Harbor 不主动调用删除。

## 每片都要守住的验收

- 重复提交同一个 `clientId` 不会多一条用户消息。
- OpenCode 停掉时，相关聊天变为 `unavailable`，发送返回 502；它再起来后，这些聊天回到 `idle`，已经完成的转录还在。
- 页面刷新后，运行状态、标题、agent、模型和下拉框的选中值与刷新前一致。
- 仓库里不出现模型密钥、`.env` 或 OpenCode 的口令。样例只放在 `.env.example`。
