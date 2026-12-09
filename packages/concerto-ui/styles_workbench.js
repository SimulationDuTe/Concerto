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
    padding-right: calc(env(titlebar-overlay-width, 138px) + var(--cc-space-2));
    border-bottom: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    backdrop-filter: var(--cc-backdrop-blur);
    -webkit-backdrop-filter: var(--cc-backdrop-blur);
    min-height: 48px;
    box-sizing: border-box;
    -webkit-app-region: drag;
  }
  .cc-topbar :is(button, input, select, textarea, a),
  .cc-topbar .cc-topbar-tabs { -webkit-app-region: no-drag; }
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
    grid-template-columns: 52px clamp(160px, 22vw, 244px) minmax(0, 1fr);
    min-height: 0;
  }
  .cc-agent-bookmarks, .cc-project-sidebar {
    min-height: 0;
    overflow: auto;
    border-inline-end: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
  }
  .cc-agent-bookmarks {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 8px 4px;
  }
  .cc-agent-bookmark {
    display: grid;
    place-items: center;
    inline-size: 42px;
    min-block-size: 42px;
    flex-shrink: 0;
    border: 1px solid transparent;
    border-radius: 10px;
    background: transparent;
    color: var(--cc-text-primary);
    cursor: pointer;
  }
  .cc-agent-bookmark:hover, .cc-project-conversation:hover, .cc-project-sidebar summary:hover {
    background: var(--cc-card-nested-bg);
  }
  .cc-agent-bookmark[aria-current], .cc-project-conversation[aria-current] {
    background: var(--cc-accent-soft);
    border-color: var(--cc-border-strong);
    color: var(--cc-accent-text);
  }
  .cc-project-sidebar { padding: 12px 8px; }
  .cc-project-sidebar-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 0 4px 12px;
  }
  .cc-project-sidebar-header h2 { font-size: var(--cc-fs-body); margin: 0; }
  .cc-project-sidebar-empty { margin: 0 4px; color: var(--cc-text-secondary); }
  .cc-project-list, .cc-project-conversations { list-style: none; margin: 0; padding: 0; }
  .cc-project-tree-row { display: flex; align-items: center; gap: var(--cc-space-1); }
  .cc-project-tree-row button {
    border: 0;
    background: transparent;
    color: var(--cc-text-primary);
    min-block-size: 34px;
    cursor: pointer;
    border-radius: 6px;
  }
  .cc-project-tree-disclosure { flex: 0 0 24px; }
  .cc-project-tree-name {
    flex: 1 1 auto;
    min-inline-size: 0;
    padding-inline: var(--cc-space-2);
    font-weight: 600;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    text-align: start;
  }
  .cc-project-tree-row button:hover, .cc-project-tree-name[aria-current] { background: var(--cc-hover); }
  .cc-role-list { list-style: none; padding: 0; margin: 0; }
  .cc-role-row, .cc-mention-list button {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    inline-size: 100%;
    background: transparent;
    color: var(--cc-text-primary);
    border: 0;
    border-radius: 6px;
    padding: var(--cc-space-2);
    text-align: start;
    cursor: pointer;
  }
  .cc-role-row :is(strong, small) { display: block; }
  .cc-role-row small, .cc-mention-list small { color: var(--cc-text-secondary); }
  .cc-role-row:hover, .cc-mention-list button:hover, .cc-mention-list button[aria-pressed="true"] { background: var(--cc-hover); }
  .cc-role-form { display: grid; gap: var(--cc-space-3); }
  .cc-mention-list {
    position: absolute;
    z-index: 3;
    inset-inline: var(--cc-space-4);
    inset-block-end: 100%;
    max-block-size: min(44vh, 320px);
    overflow: auto;
    border: 1px solid var(--cc-border-subtle);
    border-radius: 12px;
    padding: var(--cc-space-1);
    background: var(--cc-panel-bg);
  }
  .cc-project-conversations { margin: 2px 0 8px 10px; }
  .cc-project-conversation, .cc-project-new-conversation {
    display: flex;
    align-items: center;
    gap: 8px;
    min-block-size: 34px;
    inline-size: 100%;
    padding: 5px 7px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--cc-text-primary);
    cursor: pointer;
    font: inherit;
    text-align: start;
  }
  .cc-project-new-conversation { width: auto; color: var(--cc-text-secondary); }
  .cc-project-new-conversation:hover { color: var(--cc-text-primary); }
  .cc-project-conversation-label { display: grid; gap: 2px; min-width: 0; }
  .cc-project-conversation-label span, .cc-project-conversation-label small, .cc-project-conversation-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-project-conversation-label small { color: var(--cc-text-secondary); font-size: var(--cc-fs-caption); }
  .cc-project-conversation-title { font-weight: 600; min-width: 0; }
  .cc-project-sidebar :is(button, summary):focus-visible, .cc-agent-bookmark:focus-visible {
    outline: 2px solid var(--cc-accent-text);
    outline-offset: -2px;
  }
  .cc-project-setup {
    max-inline-size: 520px;
    margin-inline: auto;
    padding: 36px 24px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 16px;
  }
  .cc-project-setup h1 { margin: 0; font-size: var(--cc-fs-title); }
  .cc-project-setup-directory { margin: 0; color: var(--cc-text-secondary); overflow-wrap: anywhere; }
  .cc-project-field { display: grid; gap: 6px; min-inline-size: 0; }
  .cc-project-field small { color: var(--cc-text-secondary); }
  .cc-project-field :is(input, select, textarea) {
    min-block-size: 36px;
    box-sizing: border-box;
    width: 100%;
    padding: 7px 9px;
    border: 1px solid var(--cc-border);
    border-radius: 6px;
    background: var(--cc-panel-bg);
    color: var(--cc-text-primary);
    font: inherit;
  }
  .cc-project-field textarea { resize: vertical; }
  .cc-project-directory { display: flex; align-items: end; gap: 8px; }
  .cc-project-directory label { flex: 1; }
  .cc-project-directory button { min-block-size: 36px; white-space: nowrap; }
  .cc-project-setup-actions { display: flex; gap: 8px; }
  .cc-project-setup > button { align-self: flex-start; }
  .cc-project-settings { padding-block-start: 28px; }
  .cc-project-resource-options {
    min-inline-size: 0;
    margin: 0;
    padding: 6px 0 4px;
    border: 0;
    border-block-end: 1px solid var(--cc-border-subtle);
  }
  .cc-project-resource-options legend { padding: 0; font-weight: 600; }
  .cc-project-resource {
    display: flex;
    align-items: center;
    gap: 8px;
    min-block-size: 32px;
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .cc-project-resource input { accent-color: var(--cc-accent); }
  .cc-project-resource small { color: var(--cc-text-secondary); }
  @media (max-width: 640px) {
    .cc-workbench-body { grid-template-columns: 40px minmax(112px, 29vw) minmax(0, 1fr); }
    .cc-agent-bookmark { inline-size: 32px; min-block-size: 36px; }
    .cc-project-sidebar-header { align-items: start; flex-direction: column; }
    .cc-project-setup { padding: 24px 12px; }
    .cc-project-directory { align-items: stretch; flex-direction: column; }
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
  .cc-hub-projects { display: flex; flex-direction: column; gap: var(--cc-space-2); }
  .cc-hub-projects-head { display: flex; flex-direction: column; gap: 2px; }
  .cc-hub-project-list { display: flex; flex-direction: column; gap: var(--cc-space-1); }
  .cc-hub-project-row {
    display: flex;
    align-items: center;
    gap: var(--cc-space-3);
    padding: var(--cc-space-2) var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
  }
  .cc-hub-project-row[data-open="false"] { border-style: dashed; }
  .cc-hub-project-name { font-weight: var(--cc-fw-strong); }
  .cc-hub-project-actions { display: flex; gap: var(--cc-space-1); margin-left: auto; }
  .cc-danger-text { color: var(--cc-state-blocked); }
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

  /* ---------- Agent 独立视图：工具条 + 100% 承载区 + 配置抽屉 ---------- */
  .cc-agentview {
    position: relative;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    height: 100%;
    min-height: 0;
    background: var(--cc-canvas-bg);
  }
  .cc-agentview-toolbar {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    height: 44px;
    padding: 0 var(--cc-space-4);
    border-bottom: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    box-sizing: border-box;
    -webkit-app-region: no-drag;
  }
  .cc-agentview-identity {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
  }
  .cc-agentview-name {
    font-size: var(--cc-fs-meta);
    font-weight: var(--cc-fw-heading);
    margin: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cc-run-state {
    display: inline-flex;
    align-items: center;
    gap: var(--cc-space-1);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-secondary);
    white-space: nowrap;
  }
  .cc-run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--cc-border-strong); }
  .cc-run-state[data-state="mcp"] .cc-run-dot { background: var(--cc-state-done); }
  .cc-run-state[data-state="running"] .cc-run-dot { background: var(--cc-accent); }
  .cc-run-state[data-state="absent"] .cc-run-dot { background: var(--cc-text-tertiary); }
  .cc-agentview-actions { display: flex; align-items: center; gap: var(--cc-space-1); flex: none; }
  .cc-agentview-actions .cc-ghost-btn,
  .cc-agentview-actions .cc-primary-btn { padding: 4px 10px; font-size: var(--cc-fs-caption); }
  .cc-drawer-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--cc-space-1);
    flex: none;
    border: 1px solid var(--cc-border);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    border-radius: var(--cc-radius-pill);
    padding: 5px 12px;
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    cursor: pointer;
  }
  .cc-drawer-toggle:hover { color: var(--cc-text-primary); border-color: var(--cc-border-strong); }
  .cc-drawer-toggle[aria-expanded="true"] {
    color: var(--cc-accent-text);
    border-color: var(--cc-accent-border);
    background: var(--cc-accent-soft);
  }
  .cc-drawer-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--cc-state-attention); }
  .cc-agentview-canvas { position: relative; min-height: 0; min-width: 0; display: flex; }
  .cc-dock {
    position: relative;
    flex: 1 1 auto;
    width: 100%;
    min-height: 0;
    border: none;
    border-radius: 0;
    background: var(--cc-canvas-bg);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .cc-dock-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: var(--cc-space-2);
    max-width: 30rem;
    padding: var(--cc-space-5);
  }
  .cc-dock-empty-title {
    margin: 0;
    font-size: var(--cc-fs-title);
    font-weight: var(--cc-fw-heading);
    color: var(--cc-text-primary);
  }
  .cc-config-drawer {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: min(30rem, 88%);
    display: flex;
    flex-direction: column;
    background: var(--cc-panel-bg);
    border-left: 1px solid var(--cc-border);
    box-shadow: var(--cc-shadow-pop);
    z-index: 20;
  }
  .cc-config-drawer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3) var(--cc-space-4);
    border-bottom: 1px solid var(--cc-border-subtle);
    font-size: var(--cc-fs-meta);
  }
  .cc-config-drawer-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    padding: var(--cc-space-3) var(--cc-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-3);
  }
  .cc-config-section { display: flex; flex-direction: column; gap: var(--cc-space-2); }
  .cc-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--cc-space-1) var(--cc-space-3); font-size: var(--cc-fs-caption); }
  .cc-kv dt { color: var(--cc-text-tertiary); }
  .cc-kv dd { margin: 0; color: var(--cc-text-secondary); overflow-wrap: anywhere; }

  .cc-collab {
    border-top: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
    padding: var(--cc-space-2) var(--cc-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    flex: none;
    overflow: auto;
  }
  .cc-collab[data-collapsed="false"] { max-height: 240px; }
  .cc-collab[data-collapsed="true"] { max-height: none; overflow: hidden; }
  .cc-collab-toggle { margin-left: auto; padding: 4px 10px; font-size: var(--cc-fs-caption); }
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

  /* ---------- Phase 6：统一协议会话工作区 ---------- */
  .cc-session {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    background: var(--cc-canvas-bg);
  }
  .cc-session-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
    padding: var(--cc-space-2) var(--cc-space-4);
    border-bottom: 1px solid var(--cc-border-subtle);
    background: var(--cc-card-nested-bg);
  }
  .cc-session-bar-group {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    flex-wrap: wrap;
    min-width: 0;
  }
  .cc-session-bar-right { margin-left: auto; }
  .cc-session-select {
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-input-bg);
    color: var(--cc-text-primary);
    padding: 4px 8px;
    font-family: inherit;
    font-size: var(--cc-fs-caption);
  }
  .cc-session-mini-btn {
    padding: 4px 10px;
    font-size: var(--cc-fs-caption);
  }
  .cc-session-cwd {
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-session-cwd-btn {
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-session-timeline {
    min-height: 0;
    overflow-y: auto;
    /* 面板开关只改变可用宽度；关闭滚动锚定，避免文本重排把用户阅读位置推走。 */
    overflow-anchor: none;
    padding: var(--cc-space-4) var(--cc-space-5);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-3);
  }
  .cc-session-empty {
    margin: auto;
    max-width: 34rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: var(--cc-space-2);
    padding: var(--cc-space-5);
  }
  .cc-session-msg {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3) var(--cc-space-4);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
    max-width: 58rem;
  }
  .cc-session-msg[data-concerto-msg-role="user"] {
    align-self: flex-end;
    background: var(--cc-accent-soft);
    border-color: var(--cc-accent-border);
    min-width: 14rem;
  }
  .cc-session-msg:has(> .cc-delegation-card) {
    align-self: stretch;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }
  .cc-session-msg[data-concerto-msg-role="system"] {
    background: var(--cc-card-nested-bg);
    border-style: dashed;
  }
  .cc-session-msg-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    font-size: var(--cc-fs-caption);
  }
  .cc-session-msg-body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.65;
    font-size: var(--cc-fs-meta);
    color: var(--cc-text-primary);
  }
  .cc-session-tools {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
  }
  .cc-session-tool-item {
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
    padding: var(--cc-space-1) var(--cc-space-2);
  }
  .cc-session-tool-summary {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    cursor: pointer;
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-secondary);
    list-style: none;
  }
  .cc-session-tool-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
  }
  .cc-session-code {
    margin: var(--cc-space-2) 0 0;
    padding: var(--cc-space-2);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-canvas-bg);
    color: var(--cc-text-secondary);
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 220px;
    overflow: auto;
  }
  .cc-session-request {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3) var(--cc-space-4);
    border: 1px solid var(--cc-state-attention);
    border-radius: var(--cc-radius-card);
    background: var(--cc-state-attention-bg);
    max-width: 58rem;
  }
  .cc-session-request-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }
  .cc-session-request-title {
    font-size: var(--cc-fs-meta);
    color: var(--cc-text-primary);
  }
  .cc-session-request-note {
    margin: 0;
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-secondary);
    line-height: 1.5;
  }
  .cc-session-question-item {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
  }
  .cc-session-banner {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3);
    border: 1px dashed var(--cc-state-blocked);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-nested-bg);
    max-width: 58rem;
  }
  .cc-session-composer {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-3) var(--cc-space-4);
    border-top: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
  }
  .cc-session-input {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    min-height: 58px;
    max-height: 220px;
    line-height: 1.55;
  }
  .cc-session-composer-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }

  /* ---------- 会话顶部项目状态栏（§9.9） ---------- */
  .cc-session[data-concerto-project-status="true"] {
    grid-template-rows: auto auto minmax(0, 1fr) auto;
  }
  .cc-project-status {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: var(--cc-space-2) var(--cc-space-4);
    border-bottom: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
  }
  .cc-project-status-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    min-width: 0;
  }
  .cc-project-status-eyebrow {
    flex: none;
    font-size: var(--cc-fs-micro);
    letter-spacing: 0.08em;
    color: var(--cc-text-tertiary);
    text-transform: uppercase;
  }
  .cc-project-status-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--cc-fs-meta);
    font-weight: var(--cc-fw-heading);
  }
  .cc-project-status-count {
    min-width: 18px;
    padding: 0 5px;
    border-radius: var(--cc-radius-pill);
    background: var(--cc-accent-soft);
    color: var(--cc-accent-text);
    font-variant-numeric: tabular-nums;
    text-align: center;
    font-size: var(--cc-fs-micro);
  }
  .cc-project-status-members {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .cc-project-status-members::-webkit-scrollbar { display: none; }
  .cc-project-member {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 15rem;
    padding: 1px 8px;
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-pill);
    background: var(--cc-card-nested-bg);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-secondary);
  }
  .cc-project-member-dot {
    width: 6px;
    height: 6px;
    flex: none;
    border-radius: 50%;
    background: var(--cc-state-idle);
  }
  .cc-project-member[data-tone="running"] .cc-project-member-dot { background: var(--cc-state-running); }
  .cc-project-member[data-tone="attention"] .cc-project-member-dot { background: var(--cc-state-attention); }
  .cc-project-member[data-tone="review"] .cc-project-member-dot { background: var(--cc-state-review); }
  .cc-project-member[data-tone="blocked"] .cc-project-member-dot { background: var(--cc-state-blocked); }
  .cc-project-member[data-tone="unknown"] .cc-project-member-dot { background: var(--cc-state-unknown); }
  .cc-project-member[data-tone="done"] .cc-project-member-dot { background: var(--cc-state-done); }
  .cc-project-member-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cc-text-primary);
  }
  .cc-project-member-state { flex: none; color: var(--cc-text-tertiary); }
  .cc-project-status-todo-line {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    min-width: 0;
    flex-wrap: wrap;
  }
  .cc-project-todo {
    --cc-todo-tone: var(--cc-accent-text);
    --cc-todo-bg: var(--cc-accent-soft);
    flex: 1 1 18rem;
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid color-mix(in srgb, var(--cc-todo-tone) 34%, transparent);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-todo-bg);
    color: var(--cc-text-primary);
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    text-align: left;
  }
  button.cc-project-todo { cursor: pointer; }
  button.cc-project-todo:hover { border-color: var(--cc-todo-tone); }
  .cc-project-todo[data-tone="attention"] { --cc-todo-tone: var(--cc-state-attention); --cc-todo-bg: var(--cc-state-attention-bg); }
  .cc-project-todo[data-tone="blocked"] { --cc-todo-tone: var(--cc-state-blocked); --cc-todo-bg: var(--cc-state-blocked-bg); }
  .cc-project-todo[data-tone="unknown"] { --cc-todo-tone: var(--cc-state-unknown); --cc-todo-bg: var(--cc-state-unknown-bg); }
  .cc-project-todo[data-tone="review"] { --cc-todo-tone: var(--cc-state-review); --cc-todo-bg: var(--cc-state-review-bg); }
  .cc-project-todo[data-tone="running"] { --cc-todo-tone: var(--cc-state-running); --cc-todo-bg: var(--cc-state-running-bg); }
  .cc-project-todo[data-tone="done"] { --cc-todo-tone: var(--cc-state-done); --cc-todo-bg: var(--cc-state-done-bg); }
  .cc-project-todo[data-tone="idle"] { --cc-todo-tone: var(--cc-state-idle); --cc-todo-bg: var(--cc-card-nested-bg); }
  .cc-project-todo-label {
    flex: none;
    color: var(--cc-todo-tone);
    font-weight: var(--cc-fw-heading);
  }
  .cc-project-todo-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-project-todo-source {
    flex: none;
    padding: 0 6px;
    border-radius: var(--cc-radius-pill);
    background: var(--cc-canvas-bg);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-micro);
  }
  .cc-project-todo-cta {
    flex: none;
    margin-left: auto;
    color: var(--cc-accent-text);
  }
  .cc-project-status-empty {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 0;
    color: var(--cc-text-tertiary);
    font-size: var(--cc-fs-caption);
  }
  .cc-project-status-more {
    flex: none;
    padding: 2px 4px;
    color: var(--cc-text-tertiary);
    font-size: var(--cc-fs-caption);
  }

  /* ---------- 项目对话工作区 ---------- */
  .cc-conversation-history {
    border-top: 1px solid var(--cc-border);
    padding: 8px 0;
  }
  :is(.cc-conversation-history, .cc-delegation-section, .cc-delegation-diagram) > summary {
    color: var(--cc-text-secondary);
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  :is(.cc-conversation-history, .cc-delegation-section, .cc-delegation-diagram) > summary:focus-visible {
    outline: 2px solid var(--cc-accent);
    outline-offset: 3px;
  }
  .cc-conversation-file {
    max-height: 18rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .cc-conversation-evidence-files {
    display: grid;
    gap: 6px;
    padding: 8px;
  }
  .cc-consultation-question {
    margin: 0;
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-caption);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .cc-session-workspace {
    display: flex;
    flex: 1 1 auto;
    width: 100%;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  .cc-session-main {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    display: flex;
  }
  .cc-session-main > * { min-width: 0; min-height: 0; }
  .concerto-kcard-source {
    align-self: flex-start;
    padding: 1px 7px;
    border-radius: var(--cc-radius-pill);
    background: var(--cc-accent-soft);
    color: var(--cc-accent-text);
    font-size: var(--cc-fs-micro);
  }

  /* 统一会话左侧项目与历史侧栏（对齐 T3 Code / Codex 体验） */
  .cc-session-layout {
    flex: 1 1 auto;
    min-height: 0;
    height: 100%;
    display: flex;
    overflow: hidden;
    background: var(--cc-canvas-bg);
  }
  .cc-session-layout > .cc-session {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }
  .cc-session-sidebar {
    width: 17.5rem;
    flex: 0 0 17.5rem;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--cc-border-subtle);
    background: var(--cc-panel-bg);
  }
  .cc-session-sidebar-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    padding: var(--cc-space-2) var(--cc-space-3);
    border-bottom: 1px solid var(--cc-border-subtle);
    flex-wrap: wrap;
  }
  .cc-session-sidebar-title {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-primary);
  }
  .cc-session-sidebar-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: var(--cc-space-2);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
  }
  .cc-session-sidebar-note {
    padding: var(--cc-space-2);
    margin: 0;
  }
  .cc-session-sidebar-foot {
    padding: var(--cc-space-2) var(--cc-space-3);
    border-top: 1px solid var(--cc-border-subtle);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
    align-items: flex-start;
  }
  .cc-session-group {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
  }
  .cc-session-group-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
  }
  .cc-session-group-toggle {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    padding: var(--cc-space-1) var(--cc-space-2);
    border: 0;
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-text-secondary);
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }
  .cc-session-group-toggle:hover {
    background: var(--cc-hover);
    color: var(--cc-text-primary);
  }
  .cc-session-group-caret {
    flex: 0 0 auto;
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
  }
  .cc-session-group-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cc-session-group-add {
    flex: 0 0 auto;
    width: 1.5rem;
    height: 1.5rem;
    border: 1px solid transparent;
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-text-tertiary);
    font-family: inherit;
    font-size: var(--cc-fs-meta);
    line-height: 1;
    cursor: pointer;
  }
  .cc-session-group-add:hover {
    border-color: var(--cc-border);
    background: var(--cc-hover);
    color: var(--cc-text-primary);
  }
  .cc-session-group-items {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding-left: var(--cc-space-2);
  }
  .cc-session-item {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--cc-space-2);
    border: 1px solid transparent;
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-text-primary);
    font-family: inherit;
    text-align: left;
    cursor: pointer;
  }
  .cc-session-item:hover {
    background: var(--cc-hover);
    border-color: var(--cc-border-subtle);
  }
  .cc-session-item[data-active="true"] {
    background: var(--cc-accent-soft);
    border-color: var(--cc-accent-border);
  }
  .cc-session-item-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--cc-space-2);
    min-width: 0;
  }
  .cc-session-item-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-primary);
  }
  .cc-session-item-meta {
    flex: 0 0 auto;
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
  }
  .cc-session-item-sub {
    display: flex;
    align-items: center;
    gap: var(--cc-space-1);
    font-size: var(--cc-fs-micro);
  }
  .cc-session-origin-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: var(--cc-radius-pill);
    border: 1px solid var(--cc-border-subtle);
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-micro);
  }
  .cc-session-origin-tag[data-kind="native"] {
    border-color: var(--cc-accent-border);
    background: var(--cc-accent-soft);
    color: var(--cc-text-primary);
  }
  .cc-session-origin-tag[data-kind="live"] {
    border-color: var(--cc-state-running);
    background: var(--cc-state-running-bg);
    color: var(--cc-state-running);
  }

  /* 左侧轨「+ 接入本地 ACP / CLI Agent」按钮 & 通用弹窗 */
  .cc-rail-add-btn {
    margin-top: auto;
    width: 100%;
    padding: var(--cc-space-2);
    border: 1px dashed var(--cc-border);
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-text-secondary);
    font-family: inherit;
    font-size: var(--cc-fs-caption);
    cursor: pointer;
    text-align: center;
  }
  .cc-rail-add-btn:hover {
    border-color: var(--cc-accent-border);
    background: var(--cc-accent-soft);
    color: var(--cc-text-primary);
  }
  .cc-modal-backdrop {
    position: fixed;
    inset: 0;
    background: var(--cc-overlay-bg);
    display: grid;
    place-items: center;
    z-index: 70;
    padding: var(--cc-space-4);
  }
  .cc-modal-card {
    width: min(34rem, 100%);
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-3);
    padding: var(--cc-space-4);
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-lg);
    background: var(--cc-panel-bg);
    box-shadow: var(--cc-shadow-pop);
  }
  .cc-modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cc-space-2);
    font-size: var(--cc-fs-title);
    color: var(--cc-text-primary);
  }
  .cc-modal-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--cc-space-2);
    margin-top: var(--cc-space-1);
  }
  .cc-field {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-1);
  }
  .cc-field-label {
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-secondary);
    font-weight: 600;
  }
  /* 原消息下的委派任务卡：Runtime 事实的只读投影 + 固定版本入口。 */
  .cc-delegation-card {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    margin-top: var(--cc-space-2);
    padding: var(--cc-space-3) var(--cc-space-4);
    border: 1px solid var(--cc-border);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
    max-width: 58rem;
    min-width: 0;
    container-type: inline-size;
  }
  .cc-delegation-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }
  .cc-delegation-kicker {
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
    letter-spacing: 0.04em;
  }
  .cc-delegation-title {
    flex: 1 1 auto;
    min-width: 0;
    font-size: var(--cc-fs-meta);
    color: var(--cc-text-primary);
    overflow-wrap: anywhere;
  }
  .cc-delegation-state {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 8px;
    border-radius: 999px;
    border: 1px solid var(--cc-border);
    background: var(--cc-card-nested-bg);
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-secondary);
  }
  .cc-delegation-state[data-tone="running"],
  .cc-delegation-state[data-tone="review"] { border-color: var(--cc-state-attention); color: var(--cc-state-attention); }
  .cc-delegation-state[data-tone="done"] { border-color: var(--cc-accent-border); color: var(--cc-accent-text); }
  .cc-delegation-state[data-tone="error"] { border-color: var(--cc-state-blocked); color: var(--cc-state-blocked); }
  .cc-delegation-meta {
    display: flex;
    gap: var(--cc-space-3);
    flex-wrap: wrap;
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
  }
  .cc-delegation-meta code { font-family: var(--cc-font-mono); }
  .cc-delegation-note {
    margin: 0;
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-secondary);
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  .cc-delegation-note[data-tone="error"] { color: var(--cc-state-blocked); }
  .cc-delegation-note[data-tone="ok"] { color: var(--cc-accent-text); }
  .cc-delegation-artifacts {
    display: grid;
    gap: var(--cc-space-2);
    font-size: var(--cc-fs-micro);
  }
  .cc-delegation-artifacts-label { color: var(--cc-text-tertiary); }
  .cc-delegation-link {
    padding: 1px 6px;
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-accent-text);
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    cursor: pointer;
  }
  .cc-delegation-file {
    color: var(--cc-text-secondary);
    font-family: var(--cc-font-mono);
    overflow-wrap: anywhere;
  }
  .cc-delegation-feedback {
    margin: 0;
    padding-left: 1.1rem;
    font-size: var(--cc-fs-caption);
    color: var(--cc-text-secondary);
  }
  .cc-delegation-actions {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }
  .cc-delegation-hint { font-size: var(--cc-fs-micro); color: var(--cc-text-tertiary); }
  .cc-delegation-section {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding-top: var(--cc-space-2);
    border-top: 1px solid var(--cc-border-subtle);
  }
  .cc-delegation-section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
  }
  .cc-delegation-section-head strong { font-size: var(--cc-fs-caption); color: var(--cc-text-primary); }
  .cc-delegation-section-head span { font-size: var(--cc-fs-micro); color: var(--cc-text-tertiary); }
  .cc-delegation-diagram {
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-nested-bg);
    min-width: 0;
    overflow: hidden;
  }
  .cc-delegation-diagram-summary {
    padding: var(--cc-space-2) var(--cc-space-3);
    cursor: pointer;
    color: var(--cc-text-secondary);
    line-height: 1.45;
  }
  .cc-delegation-diagram-summary::marker { color: var(--cc-accent-text); }
  .cc-delegation-diagram-name {
    margin-inline-end: 0.5em;
    color: var(--cc-text-primary);
    font-size: var(--cc-fs-caption);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .cc-delegation-diagram-meta {
    display: block;
    font-size: var(--cc-fs-micro);
    color: var(--cc-text-tertiary);
    overflow-wrap: anywhere;
  }
  .cc-delegation-diagram-meta code { font-family: var(--cc-font-mono); }
  .cc-delegation-diagram-action {
    display: inline-block;
    margin-top: 2px;
    color: var(--cc-accent-text);
    font-size: var(--cc-fs-micro);
  }
  .cc-delegation-diagram-body {
    display: flex;
    flex-direction: column;
    gap: var(--cc-space-2);
    padding: var(--cc-space-2) var(--cc-space-3) var(--cc-space-3);
    border-top: 1px solid var(--cc-border-subtle);
    min-width: 0;
  }
  .cc-delegation-evidence-wrap {
    max-inline-size: 100%;
    overflow-x: auto;
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-card);
    background: var(--cc-card-bg);
  }
  .cc-delegation-evidence-wrap:focus-visible { outline: 2px solid var(--cc-focus-ring); outline-offset: 2px; }
  .cc-delegation-evidence {
    width: 100%;
    min-width: 42rem;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: var(--cc-fs-micro);
  }
  .cc-delegation-evidence th,
  .cc-delegation-evidence td {
    padding: 7px 9px;
    text-align: start;
    vertical-align: top;
    border-bottom: 1px solid var(--cc-border-subtle);
    overflow-wrap: anywhere;
  }
  .cc-delegation-evidence th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--cc-card-nested-bg);
    color: var(--cc-text-tertiary);
    font-weight: 600;
  }
  .cc-delegation-evidence th:nth-child(1) { width: 23%; }
  .cc-delegation-evidence th:nth-child(2) { width: 35%; }
  .cc-delegation-evidence th:nth-child(3) { width: 42%; }
  .cc-delegation-evidence tbody tr:last-child td { border-bottom: 0; }
  .cc-delegation-evidence code { font-family: var(--cc-font-mono); font-size: 0.96em; overflow-wrap: anywhere; }
  .cc-delegation-project { display: block; color: var(--cc-text-primary); }
  .cc-delegation-row-meta { display: block; margin-top: 2px; color: var(--cc-text-tertiary); }
  .cc-delegation-result-head {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    flex-wrap: wrap;
    margin-bottom: 4px;
  }
  .cc-delegation-result-id { color: var(--cc-text-tertiary); }
  .cc-delegation-summary { margin: 0; }
  .cc-delegation-summary summary,
  .cc-delegation-history > summary {
    cursor: pointer;
    color: var(--cc-text-secondary);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .cc-delegation-summary p { margin: 4px 0 0; color: var(--cc-text-secondary); line-height: 1.55; white-space: pre-wrap; }
  .cc-delegation-source { display: block; margin-top: 2px; color: var(--cc-text-tertiary); font-size: var(--cc-fs-micro); }
  .cc-delegation-result-artifacts { margin-top: 6px; }
  .cc-delegation-link,
  .cc-delegation-file-link {
    display: inline-flex;
    align-items: center;
    min-height: 24px;
    padding: 1px 6px;
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: transparent;
    color: var(--cc-accent-text);
    font-family: var(--cc-font-mono);
    font-size: var(--cc-fs-micro);
    cursor: pointer;
    text-align: start;
    overflow-wrap: anywhere;
  }
  .cc-delegation-link:hover,
  .cc-delegation-file-link:hover { border-color: var(--cc-accent-border); }
  .cc-delegation-version { margin-left: 4px; color: var(--cc-text-tertiary); font-family: var(--cc-font-mono); }
  .cc-delegation-file-link { color: var(--cc-text-secondary); }
  .cc-delegation-proof { display: flex; flex-direction: column; gap: 2px; color: var(--cc-text-secondary); line-height: 1.5; }
  .cc-delegation-proof + .cc-delegation-proof { margin-top: 7px; }
  .cc-delegation-proof strong { color: var(--cc-text-primary); }
  .cc-delegation-proof[data-tone="ok"] strong { color: var(--cc-accent-text); }
  .cc-delegation-proof[data-tone="error"] strong { color: var(--cc-state-blocked); }
  .cc-delegation-empty { color: var(--cc-text-tertiary); }
  .cc-delegation-read-state {
    margin: 0;
    padding: var(--cc-space-2) var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-bg);
    color: var(--cc-text-secondary);
    font-size: var(--cc-fs-micro);
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  .cc-delegation-read-state[data-tone="warning"] { border-color: var(--cc-state-attention); }
  .cc-delegation-read-state[data-tone="denied"],
  .cc-delegation-read-state[data-tone="error"] { border-color: var(--cc-state-blocked); }
  .cc-delegation-read-state p { margin: 4px 0; }
  .cc-delegation-read-state button { margin-top: 6px; }
  .cc-delegation-history {
    margin-top: var(--cc-space-1);
    padding: var(--cc-space-2) var(--cc-space-3);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-bg);
  }
  .cc-delegation-history > .cc-delegation-evidence-wrap { margin-top: var(--cc-space-2); }
  @container (max-width: 640px) {
    .cc-delegation-evidence-wrap { overflow-x: visible; }
    .cc-delegation-evidence,
    .cc-delegation-evidence tbody,
    .cc-delegation-evidence tr,
    .cc-delegation-evidence td { display: block; width: 100%; min-width: 0; }
    .cc-delegation-evidence thead { display: none; }
    .cc-delegation-evidence tr { border-bottom: 1px solid var(--cc-border-subtle); padding: 4px 0; }
    .cc-delegation-evidence tbody tr:last-child { border-bottom: 0; }
    .cc-delegation-evidence td { border-bottom: 0; padding: 5px 9px; }
    .cc-delegation-evidence td::before {
      content: attr(data-label) "：";
      display: block;
      margin-bottom: 2px;
      color: var(--cc-text-tertiary);
      font-size: var(--cc-fs-micro);
      font-weight: 600;
    }
    .cc-delegation-diagram-body { padding-inline: var(--cc-space-2); }
  }
  .cc-binding-list { display: flex; flex-direction: column; gap: var(--cc-space-1); }
  .cc-binding-option {
    display: flex;
    align-items: center;
    gap: var(--cc-space-2);
    padding: var(--cc-space-2);
    border: 1px solid var(--cc-border-subtle);
    border-radius: var(--cc-radius-ctrl);
    background: var(--cc-card-nested-bg);
    cursor: pointer;
    font-size: var(--cc-fs-caption);
  }
  .cc-binding-option[data-selected="true"] { border-color: var(--cc-accent-border); background: var(--cc-accent-soft); }
  .cc-binding-name { color: var(--cc-text-primary); }
  .cc-binding-meta { margin-left: auto; color: var(--cc-text-tertiary); font-size: var(--cc-fs-micro); }
`
