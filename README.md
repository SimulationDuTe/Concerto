# Concerto (`dsh-concerto`)

**Concerto** 是面向 **DeepSeek Home (DSH) / Cordis** 的多智能体协作插件，让一名托管指挥者（Commander）与多名异构成员（DSH Hosted、Codex、Claude Code、Antigravity / Gemini CLI / OpenCode ACP、自定义 CLI / OpenAI 兼容 API）在同一工作台中并行协作、隔离开发并可追溯验收。

---

## 界面预览

### 1. 地图驱动的执行总览与就地详情
首屏直接呈现任务依赖与堆叠 Worktree 拓扑、实时执行流尾行、产物微芯片与右侧三页签详情（`概览与验收 / 终端与文件 / 审查与动态`），并支持随时向指挥者或运行中的成员直接插话（`/` 或节点快捷插话）。

![执行地图与就地详情](assets/screenshots/01-execution-map.png)

### 2. 结构化产物与阶段流程视图
实施计划支持「清单 / 阶段流程」双视图切换，自动按依赖分层并标记并行阶段；架构导图（Markmap）、流程图（Dagre SVG）、白板（Excalidraw）等成果支持交互浏览、缩放与 SVG/PNG 导出。

![结构化实施计划与架构导图](assets/screenshots/02-structured-artifacts.png)

### 3. 实时流终端与任务看板
任务看板按状态分栏展示依赖关系与待处理项，顶部同步展示运行中成员的命令、改动文件芯片与实时流输出，审批、裁决与解除阻塞均可在团队页内直接完成并自动唤醒指挥者。

![实时流终端与任务看板](assets/screenshots/03-kanban-and-terminal.png)

---

## 核心特性

- **多引擎异构连接器**：支持 DSH Hosted、Codex App-Server、Claude Code、ACP（Antigravity / Gemini CLI / OpenCode）、无头 CLI 及自定义 OpenAI 兼容 API，并自动为外部 Agent 注入作用域隔离的本地 MCP Bridge。
- **Git 隔离与堆叠 Worktree**：并行写任务自动创建隔离分支与 worktree，下游依赖任务可基于上游分支堆叠开发，支持一键拓扑合并与清理。
- **可审计运行时状态机**：由 SQLite 持久化驱动计划审批门禁（`planGate`）、任务状态、执行归属（含已完成上游依赖产物合法复用）、独立审查与 `unknown` 异常裁决。
- **实时可控体验**：
  - **执行地图**：Dagre 自动布局、依赖/堆叠边区分、链路高亮与就地详情检查器；
  - **双通道插话（QuickAsk）**：支持直达运行中成员（Hosted 实时插话 / 外部 Agent 队列续跑）或全局指挥者；
  - **界面动作自动唤醒**：在团队页完成审批、裁决、解阻、审查意见或清单勾选后自动唤醒指挥者，无需切回对话页。
- **项目记忆与工作流 Skill**：支持可复用的项目级 Skill、经验记录与跨项目 JSON 导入导出。

---

## 目录结构

```text
packages/dsh-concerto/
  cordis.patch.yml          # DSH Cordis 插件补丁入口
  lib/
    index.js                # Cordis 服务装配、连接器注册、事件流与唤醒桥
    team_runtime.mjs        # 权威运行时状态机（任务/执行/视图/审批/归属校验）
    runner.mjs              # 成员派发、Hosted 活跃保活、队列插话与取消
    routes.mjs              # 同源 HTTP RPC 与 SSE 实时推送路由
    workspace_scope.mjs     # 路径作用域、堆叠 Git worktree 与验证门禁
    connector/              # ACP / Claude / Codex / CLI / API / MCP Bridge 适配器
    domain/                 # 纯领域模块（状态机、执行地图、结构化工作台、主题对比度等）
    client.js               # 构建产物（由 src/client 打包生成）
  src/client/               # React 客户端工作台源码与宿主令牌样式
  scripts/                  # 客户端构建、WCAG 对比度检查与指标导出脚本
test/                       # Node 单元/集成测试与 Playwright 浏览器回归测试
```

---

## 安装与使用

### 在 DSH 中安装本地插件

1. 如修改过 `packages/dsh-concerto/src/client/`，先重新构建客户端产物：

   ```bash
   node packages/dsh-concerto/scripts/build-client.mjs
   ```

2. 在 DSH 插件管理中安装本地插件目录 `packages/dsh-concerto` 并重启 DSH。
3. 打开 **设置 → Concerto** 配置团队成员（Hosted / Codex / Claude / ACP / 自定义 API）与预设，点击「保存配置」后在团队页启动协作任务。

### 开发与测试

```bash
# 重新构建客户端 bundle
node packages/dsh-concerto/scripts/build-client.mjs

# 运行全量 Node 单元与集成测试（推荐 Node 22+）
node --test --test-isolation=none "test/*.test.mjs"

# 验证 7 组明暗/壁纸主题 WCAG 2.1 对比度
node packages/dsh-concerto/scripts/verify-theme-contrast.mjs
```

---

## License

[MIT](LICENSE)
