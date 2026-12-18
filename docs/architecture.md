# 架构

HC-1 是一个 pnpm workspace。`apps/api` 是 Fastify，`apps/web` 是 Vite + React，`packages/db` 是 Drizzle 和 PostgreSQL 16，`packages/opencode` 是 `@opencode/client` 的薄封装。Node 要求 22 及以上。

API 监听 `8787`，页面开发服务器在 `5173`。OpenCode 由 API 拉起，只绑 `127.0.0.1:4096`，口令来自 `OPENCODE_SERVER_PASSWORD`，请求用 `Basic opencode:<password>`。整个 API 进程共享这一个 OpenCode。工作区之间的隔离是 session 的 `location.directory`，不是多个 OpenCode 进程。

## 进程

`apps/api/src/index.ts` 在监听端口之前做三件事：跑迁移、注册路由、调用 `supervise()`。

`supervise()` 负责 OpenCode 的生命周期。

1. 启动前清掉已经占用 `OPENCODE_PORT` 的进程。做法是读 `/proc/net/tcp` 和 `/proc/net/tcp6` 里处于 listen 或 established 的 inode，再对上 `/proc/<pid>/fd`。不要改成按进程名去杀，避免误伤。
2. 执行 `opencode serve --hostname 127.0.0.1 --port <OPENCODE_PORT>`。二进制默认从依赖里的 `@opencode/cli` 解析，可以用 `OPENCODE_BIN` 覆盖。
3. 轮询 `/api` 的 server info，健康之后把 `unavailable` 的聊天收回 `idle`。
4. 订阅 OpenCode 的 SSE，断线后隔一秒重连。
5. 子进程退出或 health 失败时，把 `idle`、`running` 和 `needs_you` 的聊天标成 `unavailable`，然后重新拉起。`location.shutdown` 把所有聊天标成 `unavailable`。`server.connected` 再把 `unavailable` 收回 `idle`。等待中的类别一并清掉。

页面不监督 OpenCode。OpenCode 挂了，页面只看到 `unavailable`，以及发送和新建聊天返回 502 `{ error: "opencode", tag: "unavailable" }`。

## 数据

迁移在 `packages/db/drizzle/`，类型在 `packages/db/src/schema.ts`。后续改表加新的迁移，不要改已经应用到库里的文件。

| 表 | 作用 |
| --- | --- |
| `users` | 人。HC-1 只种子了一行，`00000000-0000-4000-8000-000000000001`。 |
| `workspaces` | 工作区。`root_path` 唯一，`slug` 唯一，`opencode_project_id` 在第一次成功创建 session 时记下。 |
| `members` | 工作区和用户的关系。主键是 `(workspace_id, user_id)`。角色只有 `owner`、`editor`、`viewer`。 |
| `chats` | 工作台里的一条聊天。`opencode_session_id` 唯一。列表索引是 `(workspace_id, archived_at, last_event_at desc)`。 |
| `prompt_accepts` | 一次发送的接受记录。主键是浏览器传来的 `clientId`，另有唯一约束 `(chat_id, id)`。 |
| `settings` | 按 `scope`（`user` 或 `workspace`）、`scope_id`、`key` 存 jsonb。只读写下面目录里的 key。 |
| `tasks` | 人跟踪的一件事。指向一个工作区和一条聊天，`chat_id` 唯一。`completed_at` 与 `cancelled_at` 至多一个有值，表示人标成完成或取消。不保存运行状态，也不保存工具参数。 |

`parent_chat_id` 指向 OpenCode 用 `parentID` 拉起的父聊天，删除父行时级联删掉子聊天。`archived_at` 只在这条 session 自己被归档时写入，离开归档时清掉，不级联。`run_state` 的 `needs_you` 在 HC-3 写入。旁边的 `wait_kind` 只在这个状态有值，取值 `permission`（等待许可）或 `question`（等待回答），离开 `needs_you` 时清掉。决定的正文不进这张表。

`settings` 只存这些 key。读写都经过这个目录，缺的 key 用缺省值补上，库里不认识的 JSON 不返回。

| key | scope | 形状 | 谁能读 | 谁能改 |
| --- | --- | --- | --- | --- |
| `transcript.reasoning` | `user`，`scope_id` 是用户 | `{ "open": boolean }`，缺省 `{ "open": false }` | 只有这个用户 | 只有这个用户 |
| `header.note` | `workspace`，`scope_id` 是工作区 | `{ "text": string }`，去掉首尾空白后最长 80，缺省 `{ "text": "" }` | 工作区成员。这一项影响界面 | 只有 `owner` |

`editor` 和 `viewer` 读工作区设置时只拿到影响界面的 key。这一片的工作区 key 都影响界面。个人设置不接受用户 id，所以读不到别人的 user scope。模型供应商的密钥不是 key。

删除工作区级联删除成员、聊天和任务，删除聊天级联删除 `prompt_accepts`、它的任务，以及 `parent_chat_id` 指向它的子聊天。OpenCode 那边的 session 不会跟着 Harbor 的行一起删。OpenCode 自己发出 `session.deleted` 时，Harbor 删掉对应行；删父 session 时 OpenCode 会递归删子 session。以后如果从 Harbor 发起删除，要单独决定 session 是否保留。

## 发送只生效一次

`POST /api/chats/:id/prompts` 的请求体：

```json
{ "clientId": "<uuid>", "text": "...", "delivery": "steer" | "queue", "agents": [{ "name": "..." }] }
```

`agents` 最多 8 个，原样传给 OpenCode，HC-1 的界面不填。

处理顺序：

1. 聊天必须属于当前用户所在的工作区，`viewer` 返回 403。
2. 对 `chatId:clientId` 取 `pg_advisory_lock(hashtextextended(key, 0))`。锁在归还连接时用同一条连接解开。
3. 已有 `accepted` 且已经写下 `opencode_message_id` 的记录：直接返回那条，不再调用 OpenCode。同一个 `clientId` 用在另一条聊天上返回 409 `client_id_reused`。
4. 没有记录就先插入 `accepted`。聊天不在 `running` 或 `needs_you` 时，`delivery` 强制为 `prompt`，忽略调用方传来的 steer 或 queue。
5. 调用 `session.prompt`。metadata 里带 `harborClientId` 和 `actorId`。`actorId` 是当前登录用户，同一人写入 `prompt_accepts.actor_id`。成功后把 OpenCode 的消息 id 写回 `prompt_accepts`。聊天不是 `needs_you` 时改为 `running`，并清掉 outcome；已经在等确认时保持 `needs_you` 和 `wait_kind`。没有标题时用文本前 80 字。
6. OpenCode 返回 409、`ConflictError` 或 `SessionBusyError` 时，用 `harborClientId` 在 inbox 和最近的用户消息里找回那条，找回了就当作这次发送已经生效。找不到才把记录标成 `rejected` 并返回 502。

验收脚本 `pnpm --filter @harbor/api check` 用同一个 `clientId` 发两次，断言只有一条用户消息。改发送路径时要保持这个结果。

## 事件

OpenCode 的 SSE 在 `packages/opencode/src/index.ts` 映射成内部事件，`apps/api/src/runtime.ts` 的 `apply` 落库或转发。没有对应聊天行的 session 直接丢掉。Harbor 只在一种情况下补行：`session.created` 带了 `parentID`，并且这个父 session 已经是一条聊天。没有 `parentID` 的 session、`session.forked`，以及父 session 还没有聊天行的孩子，都不建行。`server.connected` 把 `unavailable` 收回 `idle` 之后，按已有聊天向 OpenCode 列出直接子 session，把还没有行的补上，并沿子聊天继续往下。补上的行用当时的归档时间、忙闲和还悬着的许可或提问写入已有的列。

| OpenCode 事件 | Harbor |
| --- | --- |
| `session.execution.started` | `run_state=running`，清 outcome 的动作在发送时已经做了 |
| `session.execution.succeeded` | `idle`，outcome `succeeded`，并回填 agent 与模型 |
| `session.execution.failed` | `failed`，outcome `failed`，并回填 agent 与模型 |
| `session.execution.interrupted` | `idle`，outcome `interrupted` |
| `session.idle` | 仅当当前已是 `running` 时改为 `idle`，不改 outcome |
| `session.text.delta` / `text.ended` / `reasoning.delta` | 只转发，不落库 |
| `session.tool.input.started` / `tool.success` / `tool.failed` | 转发为 `streaming` / `completed` / `error` |
| `session.shell.started` / `shell.ended` | 转发 |
| `session.agent.selected` / `session.model.selected` | 写聊天行 |
| `session.renamed` | 写标题 |
| `session.created`，且 `parentID` 已是一条聊天 | 插入子聊天，`parent_chat_id` 指向父行。同一 `opencode_session_id` 已有行则不动。不复制 metadata |
| `session.created`，没有 `parentID`，或父 session 没有聊天行 | 丢掉 |
| `session.forked` | 丢掉。分叉不是子聊天 |
| `session.archived` | 写这一行的 `archived_at`。不改 `run_state`，不级联子聊天 |
| `session.unarchived` | 清掉这一行的 `archived_at` |
| `session.deleted` | 删掉这一行。子聊天行由 `parent_chat_id` 级联删掉。随后的子 session `session.deleted` 找不到行就结束 |
| `permission.asked` | `needs_you`，`wait_kind=permission`。事件里的许可内容不落库 |
| `permission.replied` | 再看 OpenCode 里还悬着的许可和提问。都没有，且当前是 `needs_you`，回到 `running` 并清掉 `wait_kind`。已经结束的一轮不被这帧改回 `running` |
| `form.created`，且 `metadata.kind` 为 `question` | `needs_you`，`wait_kind=question`。若已经在等许可，类别仍是 `permission`。表单正文不落库 |
| `form.replied` / `form.cancelled` | 与 `permission.replied` 相同，按还悬着的许可和提问决定留在 `needs_you` 还是回到 `running` |

其他 form 不改变运行状态。提问就是 OpenCode 里 `metadata.kind` 为 `question` 的 form。

文本、思考、工具和 shell 的权威记录是 OpenCode 的消息，不是 Harbor。转发只为了让开着的页面不用轮询。`GET /api/chats/:id/messages` 按时间正序向 OpenCode 要一页，`cursor` 原样往下传。响应另外带 `actors`：这一页用户消息的发送者，从 user id 映射到 `{ id, name }`。名字读 `users`。`actorId` 优先用 OpenCode metadata 里已经写下的值，缺了再用 `prompt_accepts.actor_id`。正文仍不进 Harbor。

内部总线在 `apps/api/src/bus.ts`，只活在这个 API 进程的内存里。帧的形状是 `{ seq, chatId, type, payload }`。`seq` 从 1 起在本进程内单调递增，不写进 Postgres。最近 2000 帧留在内存里供补放。

WebSocket `GET /api/ws` 的第一条客户端消息是 `{ chats: [chatId], afterSeq? }`。连接要带着登录 cookie。没有登录，服务端用 1008 关掉。hello 里的聊天都必须属于当前用户所在的工作区，否则同样 1008。两个人订阅同一条聊天时，帧仍从这一个进程的总线推出去。`afterSeq` 缺省或为 `0` 表示页面没有游标，不补历史，之后只推新帧。大于 0、且内存里还留着紧接着的帧时，按 `seq` 补上这些聊天错过的帧。补不上时（`afterSeq` 超过本进程的序号，或需要的帧已经被挤出内存，包括订阅者曾因积压超过 200 帧被 1013 关掉后又落得太远）服务端先发 `{ seq, chatId: null, type: "gap", payload: { afterSeq } }`，然后继续推新帧。`seq` 是页面应接上的游标。页面收到 `gap` 就丢掉内存里的增量，重新拉 `GET /api/chats/:id/messages`。转录以消息列表为准，不把补放当成另一份记录。非法的 hello 用 1008 关掉。

## HTTP

除了上面的发送和消息，路由是：

- `GET /api/health`：进程在不在，以及 OpenCode 是否健康。不用登录。
- `POST /api/login`：`{ email, name? }`。邮箱已有对应用户就登录，没有就建一行；`name` 只在新建时使用。响应是 `{ id, email, name }`，并设置 HttpOnly cookie。不存口令，也不另做会话表。签名密钥是 `HARBOR_AUTH_SECRET`，样例在 `.env.example`。
- `POST /api/logout`：清掉登录 cookie，204。退出之后浏览器不再带这个 cookie；Harbor 没有一份可以吊销的会话名单。
- `GET /api/me`：当前用户。未登录 401。
- `POST /api/workspaces`、`GET /api/workspaces`：创建和列出当前用户的工作区。创建者成为 `owner`。
- `POST /api/workspaces/:id/chats`、`GET /api/workspaces/:id/chats`：创建 session 并插入聊天；列表默认不含已归档，也不包含已归档聊天的子孙。`archived=true` 才把这些行包含进来，嵌套关系仍是 `parent_chat_id`。`q` 按标题做不区分大小写的包含匹配，通配符 `%` 和 `_` 会先去掉；命中子聊天时，它的祖先留在结果里。
- `GET /api/workspaces/:id/agents`、`GET /api/workspaces/:id/models`：给下拉框的目录。
- `GET /api/settings/user`、`PUT /api/settings/user`：当前登录用户的个人设置。`PUT` 正文是 `{ "key": "transcript.reasoning", "value": { "open": true } }`。返回 `{ "scope": "user", "settings": { ... } }`。
- `GET /api/workspaces/:id/settings`、`PUT /api/workspaces/:id/settings`：工作区设置。不是成员返回 404。`PUT` 正文是 `{ "key": "header.note", "value": { "text": "..." } }`。`editor` 和 `viewer` 返回 403，读的时候只看到影响界面的项。未知 key、写错 scope，或值的形状不对，返回 400。
- `GET /api/workspaces/:id/members`：这个工作区的成员，`{ userId, email, name, role }`。不是成员时 404。
- `POST /api/workspaces/:id/members`：`{ email, role }` 邀请。只插入 `members`；人还不存在时先补一行 `users`。只有 `owner`。已是成员返回 409 `already_member`。`editor` 和 `viewer` 返回 403。
- `POST /api/workspaces/:id/members/:userId`：`{ role }` 改角色。只有 `owner`。改完会没有 `owner` 时返回 409 `last_owner`。
- `DELETE /api/workspaces/:id/members/:userId`：移出成员。只有 `owner`。不能移出最后一个 `owner`，同样是 409 `last_owner`。成功是 204。
- `GET /api/workspaces/:id/tasks`：当前工作区的任务。每项带上它指向的聊天的 `title`、`run_state`、`wait_kind`、`outcome`。未标记的排在前面。没有运行状态字段，也没有工具参数。
- `POST /api/workspaces/:id/tasks`：`{ chatId }`。聊天必须属于这个工作区。这条聊天已经有任务时返回原来的那条。`viewer` 返回 403。
- `POST /api/tasks/:id/mark`：`{ mark: "completed" | "cancelled" | "open" }`。只改人的标记，不改聊天的 `run_state`。`open` 把两个时间都清掉。`viewer` 返回 403。
- `GET /api/chats/:id`：聊天行，外加 `pending` 和 `ask`。`pending` 是 `prompt_accepts` 里 `delivery=queue`、`status=accepted`、且还没出现在 OpenCode 消息列表中的发送。每项是 `{ clientId, opencodeMessageId, text }`。正文不另存；inbox 里还能读到时带上 `text`，否则 `text` 为 null。`ask` 只在 `needs_you` 时向 OpenCode 读当前这一条许可或提问，不落库；不是这个状态时为 null。有许可时先给出许可。
- `POST /api/chats/:id/decisions`：把决定原样交给 OpenCode。许可是 `{ kind: "permission", id, decision: "once" | "always" | "reject" }`，提问是 `{ kind: "question", id, answer }` 或 `{ kind: "question", id, dismiss: true }`。成功是 204。Harbor 不保存正文。`viewer` 返回 403。
- `POST /api/chats/:id/interrupt`：若当前是 `needs_you`，先拒绝还没处理的许可并取消提问，再 `session.interrupt({ resume: false })`。聊天改为 `idle`，outcome `interrupted`，`wait_kind` 清掉。
- `POST /api/chats/:id/agent`、`POST /api/chats/:id/model`：切换并写回聊天行，成功是 204。

当前用户来自登录 cookie。`requireMember` 找不到成员时返回 404，不暴露工作区是否存在。`viewer` 的写操作返回 403。除了健康检查、登录和退出，请求都要先认出这个人。

请求体不合法返回 400 `{ error: "invalid_request", issues }`。`root_path` 不是绝对路径、目录不存在或不是目录，返回 400。

## 页面

`apps/web` 用 TanStack Router 和 TanStack Query。路由是 `/`、`/w/$workspaceId`、`/w/$workspaceId/settings`、`/w/$workspaceId/c/$chatId`。

`/w/$workspaceId/settings` 的中栏是设置。个人项决定思考过程是否默认展开，人仍可以收起或展开。工作区项是名称旁边的一行说明，只有所有者能改。模型一节说明密钥在 OpenCode 配置，页面上没有密钥输入框。

打开页面要先登录。打开一条聊天时拉消息列表，并让 WebSocket 订阅当前工作区的聊天。用户消息标出发送者的名字。页面记住最后一帧的 `seq`。连接断开后用同一个 `afterSeq` 重连；能补上的文本增量接在已经收到的正文后面，和消息列表里的正文按更完整的那份显示。收到 `gap` 就清掉这份增量并重新拉消息列表。用户气泡在请求返回前就画出来；失败时标「发送失败」，下次重试沿用原来的 `clientId`。还没进列表的 queue 从 `GET /api/chats/:id` 的 `pending` 画出来。

左栏把 `parent_chat_id` 非空的聊天嵌在父聊天下面，并标成子聊天。打开子聊天时，页头链回父聊天。下半是任务。跟踪当前聊天会记下工作区和聊天；换一条聊天或回到工作区首页，任务还在，进度仍是那条聊天的运行状态。完成、取消、重新打开只改标记。

右栏的实时工具来自这一次连接里收到的 `tool` 帧，包括补放还留在内存里的帧。刷新后，或序号接不上而重新拉到消息列表时，这一轮已经落在消息里的工具从 tool part 读取名字和状态，接上还在流动的帧。不读取、也不保存工具参数。更早一轮的工具留在转录里，不进右栏。

`needs_you` 时右栏在工具列表之上显示类别，并给出当前这一条许可或提问。类别来自 `chats.wait_kind`，刷新后还在；正文每次向 OpenCode 读。提交决定不另开聊天。

## 不要打破的决定

- 不在 Harbor 里保存消息正文、工具参数或模型密钥。
- 不绕过 `clientId` 直接调用 `session.prompt`。
- 不根据页面是否打开来决定一轮是否继续。
- 不把一个工作区做成一个 OpenCode 进程，除非以后的切片明确改掉「一个 API 进程一个 serve」。
- 不把 `needs_you`、归档、子聊天写成第二套状态；用已经在 `chats` 上的列。
- 不给任务另做一套运行状态。完成和取消只是人的标记。
