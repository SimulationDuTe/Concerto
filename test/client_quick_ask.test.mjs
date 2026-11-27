import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  QUICK_ASK_PHRASES_KEY,
  QUICK_ASK_POS_KEY,
  QUICK_ASK_DEFAULT_PHRASES,
  QUICK_ASK_QUOTE_MAX,
  QUICK_ASK_MAX_PHRASES,
  addQuickPhrase,
  buildQuickAskRequest,
  buildQuickAskText,
  clampQuickAskPos,
  describeQuickAskContext,
  normalizeQuickAskContext,
  normalizeQuickPhrases,
  normalizeSelectionQuote,
  quickAskAnchorLabel,
  readQuickAskPhrases,
  readQuickAskPos,
  removeQuickPhrase,
  writeQuickAskPhrases,
  writeQuickAskPos,
} from '../packages/dsh-concerto/lib/domain/quick_ask.mjs'

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    dump: () => map,
  }
}

test('支柱1：TEAM_CSS 只在团队视图活跃时隐藏同级宿主底栏，并收紧 160px 底部占位', () => {
  const bundle = readFileSync(new URL('../packages/dsh-concerto/lib/client.js', import.meta.url), 'utf8')

  // 限域 :has() 规则：只有当团队视图处于当前滚动容器内时，才隐藏同级 [data-composer-seat]。
  assert.match(
    bundle,
    /\[data-conversation-scroll\]:has\(\[data-concerto-team-view\]\) > \[data-composer-seat\]\s*\{\s*display: none !important;/,
    'must ship the scoped :has() rule hiding the sibling composer seat',
  )
  assert.doesNotMatch(
    bundle,
    /(?:^|\n)\s*\[data-composer-seat\]\s*\{/,
    'composer hiding must stay scoped to the team view, never a bare global rule',
  )

  // 团队视图不再给已隐藏的大输入框预留 160px 巨型底部空白。
  assert.match(bundle, /\.concerto-team-view\s*\{[^}]*padding: 0 clamp\(12px, 2%, 24px\) 36px;/)
  assert.doesNotMatch(bundle, /padding: 0 clamp\(12px, 2%, 24px\) 160px/)

  // 清场属性必须保留（DSH 靠它隐藏窄聊天宽度拖拽手柄并给自定义视图全宽内部滚动）。
  assert.match(bundle, /data-conversation-composer-overlay/)

  // QuickAsk 的存储键与浮标/入口标记必须真的进包。
  assert.ok(bundle.includes(QUICK_ASK_PHRASES_KEY))
  assert.ok(bundle.includes(QUICK_ASK_POS_KEY))
  assert.ok(bundle.includes('data-concerto-quick-ask-trigger'))
  assert.ok(bundle.includes('data-concerto-selection-ask'))
  assert.match(bundle, /\.concerto-quick-ask\s*\{[^}]*width: min\(420px, calc\(100vw - 24px\)\);/)

  // 两个浮层都带 concerto-surface 并 portal 到 body：团队视图有 container-type（layout containment），
  // 会把 fixed 后代变成自己的包含块，浮层留在视图内就会跟着内部滚动而不是贴住视口。
  assert.ok(bundle.includes('concerto-surface concerto-quick-ask'))
  assert.ok(bundle.includes('concerto-surface concerto-selection-ask'))
  assert.ok(bundle.includes('createPortal'))
})

test('QuickAsk 上下文锚点归一化与紧凑芯片文案', () => {
  const ctx = normalizeQuickAskContext({
    taskId: '  task-2 ',
    taskTitle: '后端接口',
    memberId: 'codex',
    executionId: ' exec-1 ',
    quote: '  日志里出现   EADDRINUSE  ',
    sourceLabel: '实时执行',
  })
  assert.deepEqual(ctx, {
    taskId: 'task-2',
    taskTitle: '后端接口',
    memberId: 'codex',
    executionId: 'exec-1',
    quote: '日志里出现 EADDRINUSE',
    sourceLabel: '实时执行',
  })
  assert.equal(describeQuickAskContext(ctx), 'task-2 · 后端接口 · codex')
  assert.equal(quickAskAnchorLabel(ctx), 'task-2 · 后端接口 · codex')
  assert.equal(quickAskAnchorLabel({}), '全局指挥者')
  assert.equal(quickAskAnchorLabel({ executionId: 'exec-9' }), 'exec-9')
})

test('QuickAsk 正文拼装：上下文锚点 + 划选引用 + 插话本身', () => {
  const text = buildQuickAskText({
    text: '先补充边界测试再提交',
    context: { taskId: 'task-2', taskTitle: '后端接口', memberId: 'codex', quote: '日志里出现 EADDRINUSE', sourceLabel: '实时执行' },
  })
  assert.equal(text, [
    '【插话上下文】task-2 · 后端接口 · codex（实时执行）',
    '【引用片段】日志里出现 EADDRINUSE',
    '【插话】先补充边界测试再提交',
  ].join('\n'))

  // 无锚点无引用时退化为纯插话，不塞空标签。
  assert.equal(buildQuickAskText({ text: '  换个实现  ', context: {} }), '换个实现')
  assert.equal(buildQuickAskText({ text: '看一下', context: { quote: '  被引用的片段  ' } }), '【引用片段】被引用的片段\n【插话】看一下')

  // 超长引用被截断，避免把整篇日志塞进指挥者队列。
  const long = 'x'.repeat(QUICK_ASK_QUOTE_MAX + 20)
  const truncated = buildQuickAskText({ text: '看看这段', context: { quote: long } })
  const quoteLine = truncated.split('\n').find((line) => line.startsWith('【引用片段】')) || ''
  assert.ok(quoteLine.startsWith('【引用片段】'))
  assert.ok(quoteLine.endsWith('…'))
  assert.equal(quoteLine.length, '【引用片段】'.length + QUICK_ASK_QUOTE_MAX + 1)
})

test('划选引用闸门：只接受 4–400 字非空选区', () => {
  assert.equal(normalizeSelectionQuote('abc'), '')
  assert.equal(normalizeSelectionQuote('   \n  '), '')
  assert.equal(normalizeSelectionQuote('abcd'), 'abcd')
  assert.equal(normalizeSelectionQuote('a\n b   c d'), 'a b c d')
  assert.equal(normalizeSelectionQuote('x'.repeat(QUICK_ASK_QUOTE_MAX + 1)), '')
})

test('发送请求复用 /runs/suggest，携带 commandId 与任务锚点', () => {
  const commander = buildQuickAskRequest({
    sessionId: 's-1',
    context: { taskId: 'task-2', taskTitle: '后端接口', memberId: 'codex' },
    text: '重点检查这个报错原因',
    commandId: 'quick-ask-1',
  })
  assert.equal(commander.path, '/runs/suggest')
  assert.equal(commander.body.sessionId, 's-1')
  assert.equal(commander.body.taskId, 'task-2')
  assert.equal(commander.body.commandId, 'quick-ask-1')
  assert.equal(commander.body.text, '【插话上下文】task-2 · 后端接口 · codex\n【插话】重点检查这个报错原因')
  assert.equal(commander.body.targetMode, undefined)

  // 空会话或空正文不发请求
  assert.equal(buildQuickAskRequest({ sessionId: '', text: 'hi' }), null)
  assert.equal(buildQuickAskRequest({ sessionId: 's-1', text: '   ' }), null)

  // targetMode='member' 预留给下一阶段直达执行中成员
  const member = buildQuickAskRequest({
    sessionId: 's-1',
    context: { taskId: 'task-2', memberId: 'codex', executionId: 'exec-1' },
    text: '先暂停这一步，等我确认',
    commandId: 'quick-ask-2',
    targetMode: 'member',
  })
  assert.equal(member.path, '/tasks/steer')
  assert.equal(member.body.targetMode, 'member')
  assert.equal(member.body.executionId, 'exec-1')
})

test('快捷短语：默认四条、持久化往返、去重与上限', () => {
  const storage = memoryStorage()
  const defaults = readQuickAskPhrases(storage)
  assert.deepEqual(defaults, [...QUICK_ASK_DEFAULT_PHRASES])
  assert.equal(defaults.length, 4)

  const added = addQuickPhrase(defaults, '  重点检查这个报错原因 ')
  assert.equal(added.added, false)
  assert.equal(added.reason, 'duplicate')
  assert.equal(added.phrases.length, 4)

  const next = addQuickPhrase(defaults, '先跑一遍 lint')
  assert.equal(next.added, true)
  const persisted = writeQuickAskPhrases(storage, next.phrases)
  assert.equal(JSON.parse(storage.getItem(QUICK_ASK_PHRASES_KEY)).length, 5)
  assert.deepEqual(readQuickAskPhrases(storage), persisted)

  // 大小写差异视为重复
  assert.equal(addQuickPhrase(['Check Logs'], 'check logs').added, false)
  // 空白与长度归一化
  assert.deepEqual(normalizeQuickPhrases(['  a   b  ', 'A B', '', 'c']), ['a b', 'c'])
  // 删除
  assert.deepEqual(removeQuickPhrase(persisted, '先跑一遍 lint'), [...QUICK_ASK_DEFAULT_PHRASES])
  // 上限
  const full = Array.from({ length: QUICK_ASK_MAX_PHRASES }, (_, i) => `p${i}`)
  const overflow = addQuickPhrase(full, 'p-new')
  assert.equal(overflow.added, false)
  assert.equal(overflow.reason, 'limit')
  // 损坏的存储回落到默认短语而不是抛错
  storage.setItem(QUICK_ASK_PHRASES_KEY, '{not json')
  assert.deepEqual(readQuickAskPhrases(storage), [...QUICK_ASK_DEFAULT_PHRASES])
})

test('浮层位置记忆：容错读取、取整写入、复位与视口夹取', () => {
  const storage = memoryStorage()
  assert.equal(readQuickAskPos(storage), null)
  assert.deepEqual(writeQuickAskPos(storage, { x: 120.4, y: 88.6 }), { x: 120, y: 89 })
  assert.deepEqual(readQuickAskPos(storage), { x: 120, y: 89 })
  assert.equal(writeQuickAskPos(storage, null), null)
  assert.equal(storage.getItem(QUICK_ASK_POS_KEY), null)

  storage.setItem(QUICK_ASK_POS_KEY, '{"x":"bad","y":10}')
  assert.equal(readQuickAskPos(storage), null)

  const box = clampQuickAskPos({ x: 900, y: 700 }, { width: 800, height: 600, boxWidth: 420, boxHeight: 300 })
  assert.deepEqual(box, { x: 372, y: 292 })
  const tiny = clampQuickAskPos({ x: -50, y: -50 }, { width: 320, height: 480, boxWidth: 400, boxHeight: 300 })
  assert.deepEqual(tiny, { x: 8, y: 8 })
})
