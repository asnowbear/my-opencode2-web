# Harbor

Cursor 形态的工作台，agent 循环由 OpenCode v2 执行。这一版做到 HC-5：单人聊天、文本增量、切换 agent、停止、合上页面再打开时接上同一轮、一轮停住时等你确认许可或提问、把一条聊天跟踪为任务，以及设置。

后续开发先看设计文档，再改代码：

- [产品](docs/product.md)：工作台形态、运行状态、哪些能力属于 OpenCode。
- [架构](docs/architecture.md)：进程、表、发送幂等、事件和现有 HTTP。
- [开发切片](docs/roadmap.md)：HC-1 已完成的范围，以及后面每一片该接在哪。

## 运行

需要 Node 22、pnpm、PostgreSQL 16，以及本机可执行的 OpenCode CLI（依赖里的 `@opencode/cli`）。

```bash
cp .env.example .env
pnpm install
pnpm --filter @harbor/api dev
pnpm --filter @harbor/web dev
```

API 在 `8787`，界面在 `5173`。第一次打开时填一个本机绝对路径作为工作区。模型凭证配在 OpenCode 里，不进 Harbor 的库。

切片 1 没有登录。所有请求都算种子用户 `dev@harbor.local`。

## 验收

API 起来之后：

```bash
pnpm --filter @harbor/api check
```

脚本会创建临时目录和工作区，发送同一 `clientId` 两次，确认只有一条用户消息，然后停止。
