/**
 * 桌面工作台外壳样式。
 *
 * 与 TEAM_CSS 同一套 `--cc-*` 设计令牌，零硬编码颜色、零硬编码字号：
 * 所有颜色/字号都通过 var(--cc-*) 解析，暗亮主题只需切换 html[data-theme]。
 */
export const WORKBENCH_CSS = `
  html, body, #root { height: 100%; margin: 0; }
  body {
    background: var(--cc-canvas-bg);
    color: var(--cc-text-primary);
    font-family: var(--cc-font-sans);
    font-size: var(--cc-font-size);
    overflow: hidden;
  }

  .cc-workbench {
    height: 100%;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    background: var(--cc-canvas-bg);
    color: var(--cc-text-primary);
  }

  /* ---------- 顶部项目条 ---------- */
  .cc-topbar {
    display: flex;
    align-items: center;
    gap: var(--cc-space-3);
    padding: var(--cc-space-2) var(--cc-space-4);
    border-bottom: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    backdrop-filter: var(--cc-backdrop-blur);
    -webkit-backdrop-filter: var(--cc-backdrop-blur);
    min-height: 48px;
    box-sizing: border-box;
  }
  .cc-topbar-brand {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    font-size: var(--cc-fs-title);
    font-weight: var(--cc-fw-heading);
    letter-spacing: 0.02em;
    padding-right: var(--cc-space-3);
    border-right: 1px solid var(--cc-border-subtle);
  }
  .cc-topbar-tabs {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    flex: 1 1 auto;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .cc-topbar-tabs::-webkit-scrollbar { display: none; }
  .cc-tab {
    display: inline-flex;
    align-items: center;
    gap: var(--cc-space-1);
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--cc-radius-pill);
    background: transparent;
    color: var(--cc-text-secondary);
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    cursor: pointer;
    white-space: nowrap;
    max-width: 220px;
    transition: background-color var(--cc-dur-fast) var(--cc-ease), color var(--cc-dur-fast) var(--cc-ease);
  }
  .cc-tab:hover { background: var(--cc-hover); color: var(--cc-text-primary); }
  .cc-tab[aria-selected="true"] {
    background: var(--cc-accent-soft);
    border-color: var(--cc-accent-border);
    color: var(--cc-accent-text);
  }
  .cc-tab-label { overflow: hidden; text-overflow: ellipsis; }
  .cc-tab-close {
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    padding: 0 2px;
    font-size: var(--cc-fs-caption);
    opacity: 0.7;
    font-family: inherit;
  }
  .cc-tab-close:hover { opacity: 1; }
  .cc-tab-add {
    border: 1px dashed var(--cc-border);
    background: transparent;
    color: var(--cc-text-secondary);
    border-radius: var(--cc-radius-pill);
    padding: 6px 10px;
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    cursor: pointer;
    white-space: nowrap;
  }
  .cc-tab-add:hover { color: var(--cc-accent-text); border-color: var(--cc-accent-border); }
  .cc-topbar-actions { display: flex; align-items: center; gap: var(--cc-space-2); flex: none; }
  .cc-switch {
    display: inline-flex;
    align-items: center;
    gap: var(--cc-space-2);
    padding: 5px 10px;
    border-radius: var(--cc-radius-pill);
    border: 1px solid var(--cc-border);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    cursor: pointer;
  }
  .cc-switch[aria-pressed="true"] {
    border-color: var(--cc-state-attention);
    color: var(--cc-state-attention);
    background: var(--cc-state-attention-bg);
  }
  .cc-switch-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--cc-border-strong);
  }
  .cc-switch[aria-pressed="true"] .cc-switch-dot { background: var(--cc-state-attention); }
  .cc-icon-btn {
    border: 1px solid var(--cc-border);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    border-radius: var(--cc-radius-pill);
    padding: 5px 10px;
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    cursor: pointer;
  }
  .cc-icon-btn:hover { color: var(--cc-text-primary); border-color: var(--cc-border-strong); }

  /* ---------- 主体：左轨 + 画布 ---------- */
  .cc-workbench-body {
    display: grid;
    grid-template-columns: minmax(200px, 248px) minmax(0, 1fr);
    min-height: 0;
  }
  .cc-rail {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-3);
    padding: var(--cc-space-3);
    border-right: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    overflow-y: auto;
    min-height: 0;
  }
  .cc-rail-title {
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-tertiary);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding: 0 var(--cc-space-1);
  }
  .cc-rail-group { display: flex; flex-direction: column; gap: var(--cc-space-1); }
  .cc-blob-wrap { position: relative; display: flex; flex-direction: column; }
  .cc-blob-wrap .concerto-sprite { width: 100%; box-sizing: border-box; }
  .cc-blob-lease {
    display: inline-flex;
    align-items: center;
    gap: var(--cc-space-1);
    margin: 2px 0 0 var(--cc-space-5);
    padding: 1px 6px;
    border-radius: var(--cc-radius-pill);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-tertiary);
    font-size: var(--cc-fs-micro);
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    align-self: flex-start;
  }
  .cc-blob-lease[data-active="true"] { color: var(--cc-accent-text); background: var(--cc-accent-soft); }
  .cc-rail-toggle {
    border: none;
    background: transparent;
    color: var(--cc-text-tertiary);
    font-family: inherit;
    font-size: var(--cc-fs-micro);
    cursor: pointer;
    text-align: left;
    padding: var(--cc-space-1);
  }
  .cc-rail-toggle:hover { color: var(--cc-text-secondary); }

  .cc-canvas {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--cc-canvas-bg);
  }
  .cc-canvas-scroll { flex: 1 1 auto; overflow: auto; min-height: 0; }

  /* ---------- Hub 空态 ---------- */
  .cc-hub {
    padding: var(--cc-space-6);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-5);
    max-width: 960px;
    margin: 0 auto;
  }
  .cc-hub-hero { display: flex; flex-direction: column; gap: var(--cc-space-2); }
  .cc-hub-title { font-size: var(--cc-fs-display); font-weight: var(--cc-fw-heading); margin: 0; }
  .cc-hub-sub { color: var(--cc-text-secondary); font-size: var(--cc-fs-meta); margin: 0; line-height: 1.6; }
  .cc-hub-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: var(--cc-space-3);
  }
  .cc-agent-card {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
    cursor: pointer;
    text-align: left;
    font-family: inherit;
    color: var(--cc-text-primary);
  }
  .cc-agent-card:hover { border-color: var(--cc-accent-border); background: var(--cc-hover); }
  .cc-agent-card-head { display: flex; align-items: center; gap: var(--cc-space-2); font-weight: var(--cc-fw-strong); }
  .cc-agent-card-note { color: var(--cc-text-tertiary); font-size: var(--cc-fs-caption); line-height: 1.55; }
  .cc-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: var(--cc-radius-pill);
    border: 1px solid var(--cc-border);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-micro);
    white-space: nowrap;
  }
  .cc-badge[data-kind="mcp"] { color: var(--cc-accent-text); border-color: var(--cc-accent-border); background: var(--cc-accent-soft); }
  .cc-badge[data-kind="protocol"] { color: var(--cc-state-done); border-color: var(--cc-state-done); background: var(--cc-state-done-bg); }
  .cc-badge[data-kind="lite"] { color: var(--cc-state-attention); border-color: var(--cc-state-attention); background: var(--cc-state-attention-bg); }
  .cc-badge[data-kind="work_lite"] { color: var(--cc-accent-text); border-color: var(--cc-accent-border); background: var(--cc-accent-soft); }
  .cc-badge-row { display: flex; flex-wrap: wrap; gap: var(--cc-space-1); }

  /* ---------- 选角舞台 ---------- */
  .cc-stage {
    padding: var(--cc-space-5);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-4);
    max-width: 1040px;
    margin: 0 auto;
    width: 100%;
    box-sizing: border-box;
  }
  .cc-stage-head { display: flex; flex-direction: column; gap: var(--cc-space-1); }
  .cc-stage-title { margin: 0; font-size: var(--cc-fs-title); font-weight: var(--cc-fw-heading); }
  .cc-stage-sub { margin: 0; color: var(--cc-text-secondary); font-size: var(--cc-fs-caption); line-height: 1.6; }
  .cc-form-row { display: flex; gap: var(--cc-space-3); flex-wrap: wrap; }
  .cc-field { display: flex; flex-direction: column; gap: var(--cc-space-1); flex: 1 1 240px; min-width: 200px; }
  .cc-field-label { font-size: var(--cc-fs-caption); color: var(--cc-text-tertiary); }
  .cc-input {
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-input-bg);
    color: var(--cc-text-primary);
    padding: 7px 10px;
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    min-width: 0;
  }
  .cc-input:focus-visible { outline: var(--cc-focus-ring); outline-offset: 1px; }
  .cc-slots {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--cc-space-3);
  }
  .cc-slot {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    min-height: 132px;
    padding: var(--cc-space-3);
    border: 1px dashed var(--cc-border);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-nested-bg);
    text-align: left;
    font-family: inherit;
    color: var(--cc-text-primary);
    cursor: pointer;
  }
  .cc-slot[data-over="true"] { border-color: var(--cc-accent-border); background: var(--cc-accent-soft); }
  .cc-slot[data-filled="true"] { border-style: solid; border-color: var(--cc-border-strong); background: var(--cc-card-bg); }
  .cc-slot-title { display: flex; align-items: center; justify-content: space-between; gap: var(--cc-space-2); }
  .cc-slot-name { font-size: var(--cc-fs-meta); font-weight: var(--cc-fw-strong); }
  .cc-slot-hint { font-size: var(--cc-fs-micro); color: var(--cc-text-tertiary); line-height: 1.5; }
  .cc-slot-body { display: flex; flex-wrap: wrap; gap: var(--cc-space-1); }
  .cc-pool {
    display: flex;
    flex-wrap: wrap;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
  }
  .cc-pool-card {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
    padding: var(--cc-space-2);
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
    cursor: grab;
    font-family: inherit;
    color: var(--cc-text-primary);
    text-align: left;
    min-width: 148px;
  }
  .cc-pool-card:hover { border-color: var(--cc-accent-border); }
  .cc-pool-card[data-seated="true"] { opacity: 0.55; }
  .cc-pool-card-name { font-size: var(--cc-fs-meta); font-weight: var(--cc-fw-strong); }
  .cc-stage-foot { display: flex; align-items: center; gap: var(--cc-space-2); flex-wrap: wrap; }
  .cc-primary-btn {
    border: 1px solid var(--cc-accent-border);
    background: var(--cc-accent);
    color: var(--cc-on-accent);
    border-radius: var(--cc-radius-pill);
    padding: 8px 16px;
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    font-weight: var(--cc-fw-strong);
    cursor: pointer;
  }
  .cc-primary-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .cc-ghost-btn {
    border: 1px solid var(--cc-border);
    background: transparent;
    color: var(--cc-text-secondary);
    border-radius: var(--cc-radius-pill);
    padding: 8px 14px;
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    cursor: pointer;
  }
  .cc-ghost-btn:hover { color: var(--cc-text-primary); border-color: var(--cc-border-strong); }
  .cc-inline-error { color: var(--cc-state-blocked); font-size: var(--cc-fs-caption); }
  .cc-inline-hint { color: var(--cc-text-tertiary); font-size: var(--cc-fs-caption); }

  /* ---------- Agent 独立视图 ---------- */
  .cc-agentview {
    display: grid;
    grid-template-rows: minmax(0, 1fr) auto;
    min-height: 0;
    height: 100%;
  }
  .cc-agentview-main {
    min-height: 0;
    overflow: auto;
    padding: var(--cc-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-4);
  }
  .cc-agentview-head { display: flex; align-items: center; gap: var(--cc-space-3); flex-wrap: wrap; }
  .cc-agentview-name { font-size: var(--cc-fs-title); font-weight: var(--cc-fw-heading); margin: 0; }
  .cc-dock {
    position: relative;
    min-height: 280px;
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-lg);
    background:
      linear-gradient(180deg, var(--cc-card-nested-bg), var(--cc-card-bg));
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-4);
    overflow: hidden;
  }
  .cc-dock[data-empty="true"] {
    background-image: repeating-linear-gradient(45deg, transparent 0 10px, var(--cc-card-nested-bg) 10px 20px);
  }
  .cc-dock-label {
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-tertiary);
    letter-spacing: 0.04em;
    text-transform: uppercase;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }
  .cc-dock-actions { display: inline-flex; align-items: center; gap: var(--cc-space-1); }
  .cc-dock-actions .cc-ghost-btn { text-transform: none; }
  .cc-dock-body { flex: 1 1 auto; display: flex; flex-direction: column; gap: var(--cc-space-2); justify-content: center; }
  .cc-dock-rect { font-family: var(--cc-font-mono); font-size: var(--cc-fs-micro); color: var(--cc-text-tertiary); }
  .cc-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--cc-space-1) var(--cc-space-3); font-size: var(--cc-fs-caption); }
  .cc-kv dt { color: var(--cc-text-tertiary); }
  .cc-kv dd { margin: 0; color: var(--cc-text-secondary); overflow-wrap: anywhere; }

  .cc-collab {
    border-top: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    padding: var(--cc-space-3) var(--cc-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    max-height: 260px;
    flex: none;
    overflow: auto;
  }
  .cc-collab-head { display: flex; align-items: center; gap: var(--cc-space-2); flex-wrap: wrap; }
  .cc-collab-title { font-size: var(--cc-fs-meta); font-weight: var(--cc-fw-strong); }
  .cc-collab-task { color: var(--cc-text-secondary); font-size: var(--cc-fs-caption); }
  .cc-chips { display: flex; flex-wrap: wrap; gap: var(--cc-space-1); }
  .cc-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: var(--cc-radius-pill);
    border: 1px solid var(--cc-border);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-micro);
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-steer { display: flex; gap: var(--cc-space-2); align-items: center; }
  .cc-steer .cc-input { flex: 1 1 auto; }
  .cc-lite { display: flex; flex-direction: column; gap: var(--cc-space-2); }
  .cc-lite .cc-chips { display: flex; flex-wrap: wrap; gap: var(--cc-space-1); }
  .cc-lite-prompt {
    min-height: 96px;
    max-height: 160px;
    resize: vertical;
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
  }
  .cc-lite-reply { min-height: 88px; resize: vertical; }
  .cc-lite-confirm {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
  }
  .cc-stale { color: var(--cc-state-attention); border-color: var(--cc-state-attention); background: var(--cc-state-attention-bg); }
  .cc-blob-stale {
    display: inline-flex;
    align-items: center;
    margin: 2px 0 0 var(--cc-space-5);
    padding: 1px 6px;
    border-radius: var(--cc-radius-pill);
    color: var(--cc-state-attention);
    background: var(--cc-state-attention-bg);
    font-size: var(--cc-fs-micro);
    max-width: 180px;
  }
  .cc-stream {
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 96px;
    overflow: auto;
    padding: var(--cc-space-2);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
  }
  .cc-empty-note { color: var(--cc-text-tertiary); font-size: var(--cc-fs-caption); }
  .cc-team-host { height: 100%; min-height: 0; display: flex; flex-direction: column; }
  .cc-tab-shell { display: inline-flex; align-items: center; }
  .cc-notice {
    position: fixed;
    left: 50%;
    bottom: var(--cc-space-5);
    transform: translateX(-50%);
    padding: 8px 16px;
    border-radius: var(--cc-radius-pill);
    border: 1px solid var(--cc-accent-border);
    background: var(--cc-accent-soft);
    color: var(--cc-accent-text);
    font-size: var(--cc-fs-caption);
    box-shadow: var(--cc-shadow-pop);
    z-index: 40;
    max-width: 70vw;
  }
  /* Phase 2：本机扫描 / MCP 接线面板 */
  .concerto-sprite-meta small[data-presence="live"] { color: var(--cc-state-done); }
  .concerto-sprite-meta small[data-presence="running"] { color: var(--cc-accent-text); }
  .concerto-sprite-meta small[data-presence="absent"] { color: var(--cc-text-tertiary); }
  .cc-local {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-nested-bg);
  }
  .cc-preview {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-2);
    border: 1px dashed var(--cc-accent-border);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-accent-soft);
  }
  .cc-preview-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cc-space-1); }
  .cc-preview-code {
    margin: 0;
    padding: var(--cc-space-2);
    max-height: 160px;
    overflow: auto;
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    white-space: pre-wrap;
  }

  /* ---------- 应用内 MCP 连接器卡片（豆包等 app_managed 端） ---------- */
  .cc-app-mcp {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3);
    border: 1px dashed var(--cc-accent-border);
    border-radius: var(--cc-radius-card);
    background: var(--cc-accent-soft);
  }
  .cc-app-mcp-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cc-space-2); }
  .cc-app-mcp-title { color: var(--cc-text-primary); font-size: var(--cc-fs-caption); font-weight: 600; flex: 1 1 auto; min-width: 0; }
  .cc-app-mcp-note { margin: 0; color: var(--cc-text-secondary); font-size: var(--cc-fs-caption); }
  .cc-app-mcp-rows { display: flex; flex-direction: column; gap: var(--cc-space-1); }
  .cc-app-mcp-row {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr) max-content;
    align-items: center;
    gap: var(--cc-space-2);
    padding: var(--cc-space-1) var(--cc-space-2);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
  }
  .cc-app-mcp-row-json { align-items: start; }
  .cc-app-mcp-key { color: var(--cc-text-tertiary); font-size: var(--cc-fs-micro); white-space: nowrap; }
  .cc-app-mcp-val {
    margin: 0;
    color: var(--cc-text-secondary);
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .cc-app-mcp-actions { display: flex; flex-wrap: wrap; gap: var(--cc-space-1); }
  .cc-app-mcp-steps {
    margin: 0;
    padding-left: var(--cc-space-4);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-caption);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
`
