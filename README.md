# Concerto

Concerto 是一款 Windows 桌面工作台，用来协作调度本机的 AI 编程助手。你在一个统一会话里分工，Agent 各自执行和审查，任务进度、交付证据与验收结论回到发起任务的消息下。

> 整理这个设置页的信息层级，让 Antigravity 调整布局，完成后请另一位成员复测并审查。

## 一个项目怎样推进

1. **组队** — 选择 Git 项目，配置指挥官、执行成员和审查成员。
2. **分工** — 在统一会话里描述目标。指挥官提出计划，你点击「确认开工」后，任务自动继续。
3. **执行** — 执行成员按任务约束工作。需要隔离写入时，Concerto 为任务分配 Git Worktree，独立任务可以并行。
4. **验收** — 审查成员复测并提交裁定。从原消息打开任务、审查详情和当次交付引用的成果版本。

![Concerto 执行地图与任务详情](assets/screenshots/01-execution-map.png)

## 工作台提供什么

- **会话与项目面板** — 在聊天顶部查看当前项目和待办，按需展开任务、执行地图与成果。重新打开项目后，可继续查看之前的消息与审查。
- **可追溯的执行** — 计划、派发、执行、交付与审查保存在本机。取消中的任务会等待停止确认。需要人工判断的执行可从界面进入裁决。
- **版本化成果** — 清单、架构图和测试证据可随交付引用。审查记录关联当次版本，打开已有内容无需额外发起模型请求。
- **Skill 与 MCP** — 在全局中心管理资源，按项目和角色分配。外部 Agent 也可以通过可撤销的项目级 MCP 授权发起委派、查看进度和读取成果。

[查看结构化成果示例](assets/screenshots/02-structured-artifacts.png)

## 接入方式

| Agent 或入口 | 已实测的用途 | 所需环境 |
| --- | --- | --- |
| Codex | 从统一会话规划、派发，也可作为执行或审查成员 | 已配置且可运行的 Codex CLI，通过 `app-server` 接入 |
| Antigravity | 在隔离 Worktree 完成前端改动、测试并交付 | 可运行的官方 `agy` CLI、已登录账号和 ACP |
| OpenCode | 实际执行、交卷，以及同一 ACP 席位连续独立审查 | 可运行的 OpenCode CLI、ACP 和可用的模型账号 |
| 豆包工作端 | 通过 MCP 领取任务、交付并回流证据 | 豆包工作端与已连接的 Concerto MCP |
| 外部指挥 MCP | 通过项目授权委派、查询状态和读取成果 | 兼容的 MCP 客户端，已用 Codex CLI 实测。Muse 仍待实机验证 |

打开「全局中心 → 本机体检」检查本机的安装、连接和就绪状态。CLI 版本、模型账号与工具权限会影响实际可用能力。

## 在 Windows 上运行

准备 Git、Node.js 22 和至少一个已配置的 Agent。已有 Concerto 安装包时，安装后从「全局中心」检查 Agent，再创建项目并配置角色。

从源码启动：

```powershell
git clone https://github.com/SimulationDuTe/Concerto.git
cd Concerto
npm ci
npm start
```

`npm start` 会先构建界面，再启动 Electron。默认状态目录是 `~/.concerto`，保存项目配置、会话和运行记录。运行独立验收环境时，可通过 `CONCERTO_STATE_DIR` 指定另一份状态目录。

## 开发与构建

```powershell
npm test
npm run smoke
npm run diagnose:desktop
npm run pack:check
npm run dist:win
```

`dist:win` 在 `release/` 生成 Windows NSIS 安装包和便携版。`npm run dev:web` 可以只启动本地开发服务。

| 目录 | 内容 |
| --- | --- |
| `electron/` | 桌面进程、窗口和本地服务启动 |
| `packages/concerto-core/` | 任务运行时、Agent 连接器、Worktree 和 MCP |
| `packages/concerto-ui/` | 统一会话、项目面板和成果渲染 |
| `scripts/`、`test/` | 构建、诊断和回归验证 |

## 许可证

[MIT](LICENSE)
