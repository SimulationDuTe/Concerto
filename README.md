# Concerto

**Concerto** 是独立桌面工作台：一名指挥者（Commander）在多角色舞台上调度多名异构 Agent 成员（Antigravity / Codex / Claude / DSH / Trae / 豆包 / ACP 与自定义 OpenAI 兼容 API），在隔离 Git Worktree 中并行开发、按计划审批门禁推进，并可追溯验收。

渲染层是纯 React + Vite 风格 esbuild 产物，运行在 Electron 壳里；后端是本地 `127.0.0.1` 随机端口上的 Node HTTP + SSE 服务，由桌面主进程启动并注入一次性访问令牌。仓库不再依赖任何外部插件宿主。

---

## 界面预览

### 1. 地图驱动的执行总览与就地详情
首屏直接呈现任务依赖与堆叠 Worktree 拓扑、实时执行流尾行、产物微芯片与右侧三页签详情（`概览与验收 / 终端与文件 / 审查与动态`）。

![执行地图与就地详情](assets/screenshots/01-execution-map.png)

### 2. 结构化产物与阶段流程视图
实施计划支持「清单 / 阶段流程」双视图切换，自动按依赖分层并标记并行阶段；架构导图（Markmap）、流程图（Dagre SVG）、白板（Excalidraw）等成果支持交互浏览、缩放与 SVG/PNG 导出。

![结构化实施计划与架构导图](assets/screenshots/02-structured-artifacts.png)

### 3. 实时流终端与任务看板
任务看板按状态分栏展示依赖关系与待处理项，顶部同步展示运行中成员的命令、改动文件芯片与实时流输出，审批、裁决与解除阻塞均可在团队页内直接完成。

![实时流终端与任务看板](assets/screenshots/03-kanban-and-terminal.png)

---

## 核心特性

- **拖拽选角舞台**：顶栏项目切换、成员光珠轨与三角色舞台（指挥者 / 工作者 / 审查者），从 Agent 目录拖拽上座即可组队；同一 Agent 不会被重复占位。
- **席位租约**：一个 Agent 在同一时刻只服务一个项目，冲突时按 FIFO 排队并展示阻塞者，释放后自动交接。
- **多引擎连接器**：Codex App-Server、Claude Code、ACP（Antigravity / Gemini CLI / OpenCode）、无头 CLI 及自定义 OpenAI 兼容 API，并自动为外部 Agent 注入作用域隔离的本地 MCP Bridge。
- **Git 隔离与堆叠 Worktree**：并行写任务自动创建隔离分支与 worktree，下游依赖任务可基于上游分支堆叠开发，支持一键拓扑合并与清理。
- **可审计运行时状态机**：由 SQLite 持久化驱动计划审批门禁（`planGate`）、任务状态、执行归属、独立审查与 `unknown` 异常裁决。
- **实时可控体验**：执行地图（Dagre 自动布局、依赖/堆叠边区分、链路高亮）、双通道插话（QuickAsk）、界面动作轻回执。
- **项目记忆与工作流 Skill**：支持可复用的项目级 Skill、经验记录与跨项目 JSON 导入导出。

---

## 目录结构

```text
electron/
  main.mjs                 # 主进程：单实例锁、起服务、注入 preload、目录选择 IPC
  preload.mjs              # 暴露 concertoDesktop 桥（platform / pickDirectory / dockRect）
packages/concerto-core/
  runtime/                 # team_runtime / runner / routes / workspace_scope / tools / team_store
  domain/                  # 纯领域（状态机、执行地图、结构化工作台、team_profile、主题对比度）
  connector/               # ACP / Claude / Codex / CLI / API / MCP Bridge 适配器
  desktop/                 # 桌面领域：agent_catalog / agent_lease / workspace_store /
                           #            desktop_server / window_docker / trigger_engine
packages/concerto-ui/      # React 工作台：index.html / main.jsx / App.jsx / 顶栏 / 光珠轨 / 选角舞台
scripts/                   # build-renderer / dev-web / verify-theme-contrast / 指标导出比对
test/                      # Node 单元与集成测试（含桌面工作台用例）
dist/renderer/             # 构建产物：app.js / theme.css / vendor / index.html
```

---

## 安装与使用

```bash
npm install          # 安装渲染层与 Electron 依赖
npm run build:renderer   # 打包 dist/renderer
npm start            # 启动 Electron 桌面工作台
```

开发渲染层时可只起本地服务：

```bash
npm run dev:web      # 启动桌面服务并打印访问地址
```

### 测试与验收

```bash
npm test                     # 全量 Node 单元与集成测试
npm run verify:contrast      # 校验明暗/壁纸主题 WCAG 2.1 对比度
npm run smoke                # 本地冒烟（起服务 → 建项目 → bootstrap → 关服务）
```

---

## 数据位置

默认状态目录为 `~/.concerto`：

- `teams.json`：团队配置与版本历史
- `runtime.sqlite`：运行时状态机
- `desktop/workspaces.json`：桌面工作区项目、活动页签与自动化暂停位

---

## License

[MIT](LICENSE)
