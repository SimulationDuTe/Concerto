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
- **本机桌面端只读扫描**：检测安装路径、运行 PID 与 MCP 配置状态。Windows 支持从安装目录、开始菜单和应用注册记录查找桌面程序。
- **一键 MCP 接线**：把 `concerto` 条目幂等注入 JSON / TOML 配置（只动这一条，其余原样保留），写前双备份、同目录原子写，支持预览 / 移除 / 回滚。
- **常驻 MCP Hub**：本机 `POST /concerto/mcp` 暴露 `initialize` / `tools/list` / `tools/call`，外部客户端用同一个 27 件工具集取任务、报进度；未送达的插话随任意工具结果顺路带回并标记已送达。
- **Git 隔离与堆叠 Worktree**：并行写任务自动创建隔离分支与 worktree，下游依赖任务可基于上游分支堆叠开发，支持一键拓扑合并与清理。
- **可审计运行时状态机**：由 SQLite 持久化驱动计划审批门禁（`planGate`）、任务状态、执行归属、独立审查与 `unknown` 异常裁决。
- **实时可控体验**：执行地图（Dagre 自动布局、依赖/堆叠边区分、链路高亮）、双通道插话（QuickAsk）、界面动作轻回执。
- **Win32 窗口管理**：桌面端随画布切换、最小化和恢复。主动脱离会还原窗口位置。关闭工作台时，先请求关闭托管窗口，再确认对应的应用进程已退出。仍有应用等待保存或拒绝退出时，工作台会提示。
- **原生桌面标签**：已安装的内置 Windows Agent 可以在右侧子窗格中打开，切换时保留同一个原生窗口。Codex 任务走 app-server，OpenCode 任务可走 ACP，WorkBuddy 支持桌面界面。
- **分级安全触发**：协议直连 → CDP 无焦点 → UIA 三道门（进程名核验 + 系统空闲 ≥800ms + 剪贴板 150ms 还原），顶部常驻「暂停自动唤醒」熔断。
- **豆包轻回流**：无 MCP 端下发 `concerto-result` 结构化围栏，回卷自动解析成清单 / 表格 / 思维导图 / 流程图，拿不到结构化结果时强制 `checksPassed=false`。
- **全局 Skill 分类唯一真源**：`~/.concerto/skills/<id>/SKILL.md` + 6 大内置分类，按分类用**子目录级 NTFS Junction** 精准投放（磁盘永远一份），异构端（`.cursor/rules`、`.kiro/steering`）走受管只读投影。
- **MCP 唯一真源 + 聚合网关**：`~/.concerto/mcp.json` + `0600` 密库；上游 stdio/http 懒启动、空闲回收、退出整树清理，默认懒发现元工具（`concerto_search_global_tools` / `concerto_call_global_tool` / `concerto_list_skills` / `concerto_read_skill`）防 Token 爆炸，各端可一键收敛为只连 `concerto` 并保留 `.orig.bak`。
- **一键聚合 `/concerto-harvest`**：只读采矿 → 本地把密钥替换为 `{{SECRET_REF_N}}` → 任一模型归类去重 → 结构化预览确认 → 原子切换唯一真源（可一键回滚）。
- **桌面目录与自定义 Manifest**：华为码道与 Kiro 可入座派发。把 `<stateDir>/agents/<id>.json` 放进目录即可注册自定义桌面端。
- **本机联调只读体检**：`npm run diagnose:desktop`（`--json` 可选）与 `GET /desktop/diagnostics` 输出「安装 / 进程 / MCP / Skill 映射 / 触发通道 / 就绪度」矩阵，零写盘、零窗口操作。
- **项目记忆与工作流 Skill**：支持可复用的项目级 Skill、经验记录与跨项目 JSON 导入导出。

---

## 目录结构

```text
electron/
  main.mjs                 # 主进程：单实例锁、起服务、注入 preload、目录选择 / 贴合 / 启动 IPC
  paths.mjs                # 打包态与开发态路径解析（asar / asar.unpacked）
  preload.mjs              # 暴露 concertoDesktop 桥（platform / pickDirectory / dockRect）
build/icon.png             # npm run icon:build 生成（纯 Node 画图，无二进制图标仓库）
electron-builder.yml       # NSIS + Portable 打包配置（asarUnpack 解包 mcp-stdio-proxy）
packages/concerto-core/
  runtime/                 # team_runtime / runner / routes / workspace_scope / tools / team_store
  domain/                  # 纯领域（状态机、执行地图、结构化工作台、team_profile、主题对比度）
  connector/               # ACP / Claude / Codex / CLI / API / MCP Bridge 适配器
                           #   mcp-stdio-proxy.mjs：stdio ↔ HTTP 代理，透传 CONCERTO_AGENT_ID
  desktop/                 # 桌面领域：agent_catalog / agent_manifest / discovery / agent_lease /
                           #            mcp_config_injector / mcp_hub / global_registry / mcp_gateway /
                           #            skill_junction / asset_harvester / diagnostics /
                           #            window_docker / trigger_engine / lite_reflow / desktop_server
packages/concerto-ui/      # React 工作台：App / 顶栏 / 光珠轨 / 选角舞台 / 全局中心
scripts/                   # build-renderer / dev-web / verify-theme-contrast / smoke /
                           #   diagnose-desktop / pack-desktop / make-icon
test/                      # Node 单元与集成测试（Phase 1~5 全离线）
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
npm test                     # 全量 Node 单元与集成测试（Phase 1~5，全离线）
npm run verify:contrast      # 校验明暗/壁纸主题 WCAG 2.1 对比度
npm run smoke                # 本地冒烟（隔离临时目录：起服务 → 建项目 → bootstrap →
                             #   discovery → MCP initialize → 页面壳 → 关服务）
npm run diagnose:desktop     # 本机 9 端只读联调体检（Markdown；加 -- --json 出机器可读）
npm run pack:check           # 离线校验 electron-builder 打包契约（不联网、不写盘）
```

### 本机联调体检

`npm run diagnose:desktop` 与工作台「全局中心 → 本机体检」共用同一份只读报告：

| 列 | 含义 |
| --- | --- |
| 安装 | PATH / 安装目录探测（含各端非标准路径提示） |
| 进程 | 一次性进程快照匹配到的 PID |
| MCP | 已收敛到 `concerto` / 可安全接入（未注入）/ 配置损坏 / 无 MCP |
| Skill 映射 | Junction 或 `.mdc` 投影的已映射数量 |
| 触发通道 | 协议 → CDP → UIA 中当前平台真正可用的通道 |
| 就绪度 | 就绪 / 待补齐 / 未接入 + 阻塞原因 |

加 `--probe`（或视图里的「探测 Win32 桥梁」）才会做 `ping` 与系统空闲时长读取，仍不移动窗口、不碰键盘剪贴板。

### 打包（Windows NSIS / Portable）

```bash
npm run icon:build           # 生成 build/icon.png（纯 Node，无二进制图标）
npm i -D electron-builder    # 仅首次：打包工具不属于运行时依赖
npm run pack:dir             # 输出解包目录 release/win-unpacked
npm run dist:win             # 输出 NSIS 安装器 + Portable 便携版
```

打包要点：`dist/renderer` 留在 asar 内可直接读；`packages/concerto-core/connector/mcp-stdio-proxy.mjs`
通过 `asarUnpack` 解包到 `resources/app.asar.unpacked/`，注入给各端的 MCP 命令指向该真实路径，
否则外部端用系统 `node` 启动代理会 ENOENT。`test/`、`docs/`、`.aoci/`、`.git/`、`assets/screenshots/` 一律不进包。

### 本机扫描与 MCP 接入

Hub 页选中一款桌面端后，「本机实况」面板给出安装路径、PID、MCP 配置状态与 Hub 心跳，并提供四个动作：

| 动作 | 效果 |
| --- | --- |
| 预览接入 | 只读干跑，返回目标路径、`create/update/unchanged` 与变更后的条目文本 |
| 接入 MCP | 幂等写入 `concerto` 条目；首次写入前额外留一份 `.concerto.orig.bak` |
| 移除 | 只删除 `concerto` 条目，其余 MCP 与服务配置保持原样 |
| 回滚 | 优先用 `.concerto.orig.bak` 恢复，退回最近一次 `.concerto.bak` |

- 注入内容固定为 `node <repo>/packages/concerto-core/connector/mcp-stdio-proxy.mjs`，附 `CONCERTO_MCP_URL` / `CONCERTO_MCP_TOKEN` / `CONCERTO_AGENT_ID`。
- 桌面端重启后，代理用 `x-concerto-agent-id` 声明身份；Hub 侧 Bearer 校验不过一律 401。- 轻量对话端（`doubao`，`capabilities.mcp !== true`）不写任何文件，面板会说明 Phase 3 的结构化回流方案。

---

## 数据位置

默认状态目录为 `~/.concerto`：

- `teams.json`：团队配置与版本历史
- `runtime.sqlite`：运行时状态机
- `desktop/workspaces.json`：桌面工作区项目、活动页签、席位挂载与自动化暂停位
- `skills/<skill-id>/SKILL.md` + `skills-index.json`：全局 Skill 唯一真源与分类索引（各端只 Junction 指向这里）
- `mcp.json`：上游 MCP 唯一真源清单（明文密钥绝不落库）
- `mcp.secrets.json`：`0600` 隔离密库（条目里只留 `secretRef:`）
- `agents/*.json`：自定义桌面端 Manifest（零改码热注册）

MCP 接线会写在各桌面端自己的配置文件里（`~/.cursor/mcp.json`、`~/.codex/config.toml`、`~/AppData/Roaming/Claude/claude_desktop_config.json` 等），并在同目录留下 `${配置文件}.concerto.bak` 与首次接入前的 `${配置文件}.concerto.orig.bak`。删除这两个备份即等于放弃回滚能力。

---

## 阶段路线

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| Phase 1 | Electron 骨架 + 资产迁移 + 拖拽选角舞台 | ✅ |
| Phase 2 | 常驻 MCP Hub + 7 端扫描注入 + 单实例全局租约 | ✅ |
| Phase 3 | Win32 窗口贴合 + 安全分级触发 + 豆包轻回流 | ✅ |
| Phase 4 | 全局 Skill 分类 Junction + MCP 唯一真源网关 + 一键聚合 | ✅ |
| Phase 5 | 候选端（华为码道 / Kiro）+ 自定义 Manifest + 7+2 端只读体检 + Windows 打包 | ✅ |

---

## License

[MIT](LICENSE)
