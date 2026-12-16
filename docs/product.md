# 产品

Harbor 是一个 Cursor 形态的工作台。用户在这里新建工作区、开聊天、看转录、在一轮还在跑的时候插话或排队、停止，以及以后管理任务、设置和一起工作的人。agent 循环不在 Harbor 里实现，由本机的 OpenCode v2 执行。

## 谁做什么

OpenCode 拥有一次执行所需的全部状态：session、消息、模型、agent、工具循环、shell、diff、权限、提问表单、上下文压缩。Harbor 不复制这些内容，也不解析模型协议。

Harbor 拥有工作台状态：用户、工作区、成员、聊天行、一次发送是否已经被接受、运行状态、设置，以及把 OpenCode 的事件推到当前打开的页面。模型的 API key 只放在 OpenCode 的配置里，不进 Harbor 的库，也不进设置表。

一条 Harbor 聊天对应一个 OpenCode session。`chats.opencode_session_id` 是这条对应关系的唯一键。

## 工作台

界面是三栏。

- 左栏是当前工作区的聊天列表。每一行显示标题和运行状态：空闲、进行中、等你确认、失败、不可用。等你确认时这一行写出等待许可或等待回答。从这里新建聊天。
- 中栏是转录和输入框。用户消息靠右，助手消息靠左。思考过程可以展开。工具调用显示名字和状态。进行中时，Enter 是插话（steer），Ctrl 或 ⌘ Enter 是排到这一轮后面（queue）。空闲时 Enter 直接发送。进行中可以停止。
- 右栏是「这一轮」：当前运行状态，以及这一轮里实时出现的工具。等你确认时，这里给出当前这一条许可或提问，提交后仍留在这条聊天里。

第一次使用时创建一个工作区。名称给人看，根目录必须是这台机器上已经存在的绝对路径。Harbor 把它 `realpath` 之后交给 OpenCode，当作 session 的 `location.directory`。一个根目录只属于一个工作区。

聊天标题先用用户第一句话的前 80 个字。OpenCode 随后若发出 `session.renamed`，用它的标题盖掉。

agent 和模型的下拉框只列出 OpenCode 返回的、未隐藏且 mode 为 `primary` 或 `all` 的 agent，以及 enabled 的 chat 模型。OpenCode 的 session 对象经常不带当前 agent 和模型。一轮结束（变为空闲或失败）后，从最新一条助手消息把这两项写回聊天行，下拉框才有选中值。

## 运行状态

`chats.run_state` 是工作台对「这一轮现在怎样」的唯一判断，页面和后续的任务列表都读它，不自己推断。

| 状态 | 含义 |
| --- | --- |
| `idle` | 没有正在执行的一轮。outcome 可以是 `succeeded` 或 `interrupted`。 |
| `running` | OpenCode 正在执行。 |
| `needs_you` | 这一轮停住，等人处理许可或提问。列表和右栏写出等的是哪一类。决定交给 OpenCode，不写进 Harbor。 |
| `failed` | 这一轮以失败结束。 |
| `unavailable` | OpenCode 进程不在。不能新建聊天，也不能发送。 |

`outcome` 只表达上一轮怎么结束：`succeeded`、`failed`、`interrupted`。新的一轮开始时清掉。

页面合上之后，执行仍在 API 监督的 OpenCode 进程里继续。再打开时，转录从 OpenCode 的消息列表读，运行状态从 `chats` 读，还没进列表的 queue 从 `pending` 读。页面还拿着游标、并且内存里留着断线期间的帧时，WebSocket 把这些帧补上；补不上就重新拉消息列表。实时增量不写进 Postgres，也不靠轮询代替 WebSocket。

## 发送

浏览器为每一次发送生成一个 UUID，作为 `clientId`。同一次发送重试必须沿用同一个 id。Harbor 用它保证不会在 OpenCode 里留下第二条用户消息。

聊天不在跑时，投递方式是 `prompt`。正在跑或等待确认时，默认 `steer`，调用方可以明确要求 `queue`。插话或排队不会把 `needs_you` 清掉，也不另开一条聊天来回答。`viewer` 不能发送、停止、提交决定、切换 agent 或切换模型。

## HC-1 没有的产品能力

这些是产品形态的一部分，表或接口已经留了位置，但 HC-1 没有做成功能：

- 登录。所有请求都算种子用户 `dev@harbor.local`。
- 任务管理。没有任务表，右栏只显示这一轮的工具。
- 设置界面。`settings` 表已在，没有读写接口。
- 多人同时看同一工作区。`members.role` 已有 `owner`、`editor`、`viewer`，但只有种子用户这一名成员。
- 子聊天。`chats.parent_chat_id` 已在，没有创建子 session 的路径。
- diff。属于 OpenCode，界面还没展示。
