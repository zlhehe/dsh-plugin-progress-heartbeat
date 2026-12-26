import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

import {
  BASE_INTERVAL_MS,
  RECORD_TYPE,
  REPORT_LOG_KEY,
  REPORT_LOG_LIMIT,
  REPORT_LOG_VERSION,
  REQUEST_PREVIEW_MAX_LENGTH,
  REPEAT_INTERVAL_MS,
  SCHEMA_VERSION,
  SUMMARY_MAX_LENGTH,
  SUMMARY_SYSTEM_PROMPT,
  buildFallbackSummary,
  buildSummaryPrompt,
  chooseSummaryEffort,
  cleanSnippet,
  collectProgressDigest,
  describeToolCall,
  foldProgress,
  initProgressState,
  initProgressReportLog,
  foldProgressReportLog,
  normalizeTaskKey,
  parseProgressState,
  parseProgressReportLog,
  parseReportData,
  parseSummaryResponse,
  progressHeartbeatProjection,
  progressReportLogProjection,
  readReportData,
  readUserQuestion,
  setProgressPhase,
} from '../lib.js'
import {
  PROGRESS_KEY,
  ProgressReporter,
  apply,
  progressHeartbeatProjection as exportedProjection,
  resolveSummaryRoute,
  summarizeProgress,
} from '../index.js'

const event = (type, data = {}, time = 1_000) => ({ type, data, time })
const transition = (state, next) => parseProgressState(foldProgress(state, next))
const startTurn = (now = 0, turn = 1) => foldProgress(initProgressState(), event('turn/start', { turn }, now))

function reportFor(state, at, options = {}) {
  const taskKey = normalizeTaskKey(options.taskKey ?? '实现进度播报')
  const intervalMs = state.lastReportedTaskKey !== null && state.lastReportedTaskKey === taskKey
    ? REPEAT_INTERVAL_MS
    : BASE_INTERVAL_MS
  return {
    id: `ph-${state.turn}-${state.reportCount + 1}-${at}`,
    text: options.text ?? '我正在推进这项工作，并会把关键进展整理成容易理解的汇报。',
    phase: state.phase,
    at,
    turn: state.turn,
    step: state.step,
    elapsedMs: Math.max(0, at - state.startedAt),
    index: state.reportCount + 1,
    intervalMs: options.intervalMs ?? intervalMs,
    nextReportAt: at + (options.intervalMs ?? intervalMs),
    taskKey,
    ...options.overrides,
  }
}

function withReport(state, at, options = {}) {
  return transition(state, event(RECORD_TYPE, reportFor(state, at, options), at))
}

test('initial state is idle and wire-valid under the natural-language schema', () => {
  const state = initProgressState()
  assert.equal(state.version, SCHEMA_VERSION)
  assert.equal(state.version, 3)
  assert.equal(state.active, false)
  assert.equal(state.phase, 'idle')
  assert.deepEqual(parseProgressState(state), state)
  assert.equal(progressHeartbeatProjection.key, PROGRESS_KEY)
  assert.equal(progressHeartbeatProjection.wire.summary, false)
  assert.equal(progressHeartbeatProjection.stateVersion, SCHEMA_VERSION)
  assert.equal(exportedProjection, progressHeartbeatProjection)
})

test('phase transitions never move the countdown or invent work', () => {
  let state = transition(initProgressState(), event('turn/start', { turn: 1 }, 10_000))
  assert.equal(state.phase, 'starting')
  assert.equal(state.nextReportAt, 70_000)
  state = transition(state, event('step/start', { turn: 1, step: 1 }, 10_050))
  assert.equal(state.phase, 'thinking')
  assert.equal(state.step, 1)
  state = transition(state, event('assistant/message', { turn: 1, step: 1 }, 10_090))
  assert.equal(state.phase, 'answering')
  state = transition(state, event('tool/call', {
    turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"description":"整理并运行回归测试","command":"curl token=secret"}',
  }, 10_100))
  assert.equal(state.phase, 'tool')
  assert.deepEqual(state.pending, ['c1'])
  assert.equal(state.tools, 1)
  assert.equal(state.nextReportAt, 70_000)
  state = transition(state, event('tool/result', { message: { role: 'tool', toolCallId: 'c1' } }, 15_000))
  assert.equal(state.phase, 'reviewing')
  assert.deepEqual(state.pending, [])
  state = transition(state, event('step/start', { turn: 1, step: 2 }, 15_100))
  assert.equal(state.phase, 'thinking')
  assert.equal(state.nextReportAt, 70_000)
  state = transition(state, event('step/end', { turn: 1, step: 2 }, 18_000))
  assert.equal(state.phase, 'reviewing')
  state = transition(state, event('turn/end', { turn: 1 }, 19_000))
  assert.deepEqual(state, initProgressState())
})

test('parallel calls are tracked by id and malformed or orphan events keep state identity', () => {
  let state = startTurn(50, 2)
  state = transition(state, event('step/start', { turn: 2, step: 1 }, 60))
  state = transition(state, event('tool/call', { callId: 'a', name: 'read', arguments: '{"path":"a.txt"}' }, 70))
  state = transition(state, event('tool/call', { callId: 'b', name: 'grep', arguments: '{"pattern":"TODO"}' }, 71))
  assert.deepEqual(state.pending, ['a', 'b'])
  assert.equal(state.tools, 2)
  state = transition(state, event('tool/result', { message: { toolCallId: 'a' } }, 80))
  assert.equal(state.phase, 'tool')
  assert.deepEqual(state.pending, ['b'])
  state = transition(state, event('tool/result', { message: { source: { callId: 'b' } } }, 90))
  assert.equal(state.phase, 'reviewing')
  assert.deepEqual(state.pending, [])
  assert.equal(state.tools, 2)

  state = transition(state, event('tool/call', { callId: 'one', name: 'read' }, 100))
  for (const next of [
    event('user/message', { text: 'no content blocks, ignored' }),
    event('tool/call', { callId: 'one', name: 'read' }),
    event('tool/call', { callId: '', name: 'read' }),
    event('tool/call', { callId: 'two', name: 42 }),
    event('tool/result', { message: { toolCallId: 'missing' } }),
    event('assistant/message', { content: [] }),
    event('step/start', { step: 9 }),
    event('todo/write', { todos: [] }),
    event('unknown/type', {}),
  ]) assert.equal(foldProgress(state, next), state, `${next.type} should be ignored`)

  const idle = initProgressState()
  assert.equal(foldProgress(idle, event('turn/end', { turn: 1 })), idle)
  assert.equal(foldProgress(idle, event('step/start', { turn: 9, step: 1 })), idle)
  assert.equal(foldProgress(idle, event('tool/call', { callId: 'x', name: 'read' })), idle)
})

test('first report is one minute after start; unchanged semantic task backs off to two minutes', () => {
  let state = startTurn(0)
  state = transition(state, event('step/start', { turn: 1, step: 1 }, 20))
  assert.equal(state.nextReportAt, 60_000)
  state = withReport(state, 60_000, { taskKey: '实现进度播报' })
  assert.equal(state.reportCount, 1)
  assert.equal(state.intervalMs, 60_000)
  assert.equal(state.nextReportAt, 120_000)
  state = withReport(state, 120_000, { taskKey: '实现进度播报' })
  assert.equal(state.intervalMs, 120_000)
  assert.equal(state.nextReportAt, 240_000)
  state = withReport(state, 240_000, { taskKey: '实现进度播报' })
  assert.equal(state.reportCount, 3)
  assert.equal(state.intervalMs, 120_000)
  assert.equal(state.nextReportAt, 360_000)
})

test('reasoning steps, tools and switches between thinking and answering no longer reset backoff', () => {
  let state = startTurn(0)
  state = withReport(state, 60_000)
  state = withReport(state, 120_000)
  assert.equal(state.nextReportAt, 240_000)
  state = transition(state, event('step/end', { turn: 1, step: 1 }, 121_000))
  state = transition(state, event('assistant/message', { turn: 1, step: 1 }, 122_000))
  state = transition(state, event('tool/call', { callId: 'c1', name: 'read' }, 123_000))
  state = transition(state, event('tool/result', { message: { toolCallId: 'c1' } }, 124_000))
  state = transition(state, event('step/start', { turn: 1, step: 2 }, 125_000))
  assert.equal(state.nextReportAt, 240_000)
  assert.equal(state.reportCount, 2)
  state = transition(state, event('step/end', { turn: 1, step: 2 }, 126_000))
  assert.equal(state.nextReportAt, 240_000)
  state = withReport(state, 240_000)
  assert.equal(state.reportCount, 3)
  assert.equal(state.intervalMs, 120_000)
  assert.equal(state.nextReportAt, 360_000)
})

test('a changed semantic task returns to one minute after the previous report', () => {
  let state = startTurn(0)
  state = withReport(state, 60_000, { taskKey: '分析现有进度反馈' })
  state = withReport(state, 120_000, { taskKey: '分析现有进度反馈' })
  assert.equal(state.nextReportAt, 240_000)
  state = withReport(state, 240_000, { taskKey: '编写自然语言摘要器' })
  assert.equal(state.intervalMs, 60_000)
  assert.equal(state.nextReportAt, 300_000)
  state = withReport(state, 300_000, { taskKey: '编写自然语言摘要器' })
  assert.equal(state.intervalMs, 120_000)
  assert.equal(state.nextReportAt, 420_000)
})

test('a new real user instruction or changed plan pulls a backed-off timer back to the last report plus one minute', () => {
  let state = startTurn(0)
  state = withReport(state, 60_000)
  state = withReport(state, 120_000)
  assert.equal(state.nextReportAt, 240_000)

  const reminder = transition(state, event('user/message', {
    content: [{ type: 'text', text: 'synthetic time reminder' }], source: { kind: 'runtime-context' },
  }, 130_000))
  assert.equal(reminder.nextReportAt, 240_000, 'injected reminders are not a new user task')
  const asked = transition(state, event('user/message', {
    content: [{ type: 'text', text: '请改成能看懂的自然语言汇报' }], source: { kind: 'user' },
  }, 130_000))
  assert.equal(asked.intervalMs, 60_000)
  assert.equal(asked.nextReportAt, 180_000)
  assert.equal(asked.lastReportAt, 120_000)

  const planned = transition(asked, event('todo/write', {
    todos: [{ content: '改写文案', status: 'in_progress' }],
  }, 140_000))
  assert.equal(planned.nextReportAt, 180_000)
  const done = withReport(planned, 180_000, { taskKey: '改写进度汇报文案' })
  assert.equal(done.intervalMs, 60_000)
  assert.equal(done.nextReportAt, 240_000)

  let other = startTurn(0)
  other = withReport(other, 60_000)
  other = withReport(other, 120_000)
  other = transition(other, event('todo/write', { todos: [{ content: '验证新界面', status: 'pending' }] }, 130_000))
  assert.equal(other.nextReportAt, 180_000)
})

test('report records are validated as the next semantic cadence step, not guessed from activity', () => {
  let state = startTurn(0)
  state = transition(state, event('step/start', { turn: 1, step: 1 }, 5))
  state = withReport(state, 60_000)
  const same = reportFor(state, 120_000)
  assert.equal(same.intervalMs, 120_000)
  const acceptedSame = foldProgress(state, event(RECORD_TYPE, same, 120_000))
  assert.equal(acceptedSame.reportCount, 2)
  assert.equal(acceptedSame.nextReportAt, 240_000)
  assert.equal(foldProgress(acceptedSame, event(RECORD_TYPE, same, 120_000)).reportCount, 2, 'an already consumed index is ignored')
  for (const bad of [
    { ...same, index: 1 },
    { ...same, index: 3 },
    { ...same, nextReportAt: same.at + 60_000 },
    { ...same, intervalMs: 60_000, nextReportAt: 180_000 },
    { ...same, taskKey: normalizeTaskKey('另一项任务'), intervalMs: 120_000, nextReportAt: 240_000 },
    { ...same, at: 59_000 },
    { ...same, text: '' },
    { ...same, phase: 'idle' },
    { ...same, turn: null },
    { ...same, nextReportAt: 'soon' },
  ]) assert.equal(foldProgress(state, event(RECORD_TYPE, bad, 120_000)), state)
  const early = reportFor(startTurn(0), 59_999)
  assert.equal(foldProgress(startTurn(0), event(RECORD_TYPE, early, 59_999)).active, true)
  assert.equal(foldProgress(startTurn(0), event(RECORD_TYPE, early, 59_999)).reportCount, 0)
  assert.equal(foldProgress(initProgressState(), event(RECORD_TYPE, same, 120_000)).reportCount, 0)
  const late = reportFor(startTurn(0), 70_000)
  const accepted = foldProgress(startTurn(0), event(RECORD_TYPE, late, 70_000))
  assert.equal(accepted.lastReportAt, 70_000)
  assert.equal(accepted.nextReportAt, 130_000)
})

test('the schema rejects corrupt wire snapshots', () => {
  const active = { ...initProgressState(), active: true, turn: 1, step: 1, phase: 'thinking', startedAt: 10, nextReportAt: 60_010 }
  for (const bad of [
    null, {}, { ...initProgressState(), version: 2 },
    { ...initProgressState(), phase: 'unknown' }, { ...active, turn: 0 }, { ...active, phase: 'tool' },
    { ...active, phase: 'idle' }, { ...active, pending: ['x'] }, { ...active, nextReportAt: 5 },
    { ...active, intervalMs: 30_000 }, { ...active, lastReportedTaskKey: 'leak' }, { ...active, reportCount: 1 },
    { ...active, intervalMs: 120_000, reportCount: 1, lastReportAt: 20, lastReportedTaskKey: 'task', nextReportAt: 140 },
    { ...initProgressState(), active: false, pending: ['x'] }, { ...initProgressState(), reportCount: 1 },
  ]) assert.throws(() => parseProgressState(bad), /progressHeartbeat:/)
  assert.equal(parseProgressState(active).active, true)
})

test('setProgressPhase never hides a pending tool or touches idle state', () => {
  let state = startTurn(0)
  state = transition(state, event('tool/call', { callId: 'one', name: 'read' }, 1))
  assert.equal(setProgressPhase(state, 'thinking', 2), state)
  const idle = initProgressState()
  assert.equal(setProgressPhase(idle, 'thinking', 2), idle)
  state = transition(state, event('tool/result', { message: { toolCallId: 'one' } }, 3))
  const thinking = setProgressPhase(state, 'thinking', 4)
  assert.equal(thinking.phase, 'thinking')
  assert.equal(thinking.nextReportAt, 60_000)
})

test('tool descriptions send only safe, readable arguments to the summarizer', () => {
  assert.equal(describeToolCall('functions.read', '{"path":"D:\\\\work\\\\src\\\\app.js"}'), '读取文件 src/app.js')
  assert.equal(describeToolCall('write', '{"file_path":"docs/guide.md"}'), '写入文件 docs/guide.md')
  assert.equal(describeToolCall('edit', '{"path":"index.js"}'), '修改文件 index.js')
  assert.equal(describeToolCall('apply_patch', '{"input":"*** Begin Patch\\n*** Update File: a/b.js\\n*** Update File: c/d.js\\n*** End Patch"}'), '更新项目文件 b.js、d.js')
  assert.equal(describeToolCall('pwsh', '{"description":"运行回归测试","command":"curl -H token=secret"}'), '运行命令：运行回归测试')
  assert.equal(describeToolCall('pwsh', '{"command":"curl -H token=secret"}'), '执行终端命令')
  assert.equal(describeToolCall('grep', '{"pattern":"TODO_MAIN"}'), '搜索代码 TODO_MAIN')
  assert.equal(describeToolCall('glob', '{"pattern":"**/*.ts"}'), '查找文件 **/*.ts')
  assert.equal(describeToolCall('todo_write', '{"todos":[]}'), '更新任务计划')
  assert.equal(describeToolCall('skill', '{"name":"dsh-doc"}'), '加载技能 dsh-doc')
  assert.equal(describeToolCall('web_search', '{"queries":["DSH stream"]}'), '搜索资料：DSH stream')
  assert.equal(describeToolCall('unknown_tool', '{"apiKey":"should-not-leak","description":"处理资料"}'), 'unknown_tool：处理资料')
  const opaque = describeToolCall('unknown_tool', '{"apiKey":"should-not-leak"}')
  assert.equal(opaque.includes('should-not-leak'), false)
  assert.equal(opaque.includes('apiKey'), false)
  assert.equal(cleanSnippet('**标题**：参见 `方案` 与 [文档](https://example.test)'), '标题：参见 方案 与 文档')
})

test('summary parsing accepts fenced JSON, normalizes wording and rejects raw reasoning', () => {
  const raw = '```json\n{"task":"  实现 进度播报。 ","summary":"  ### 进度更新：**我正在分析**\\n怎样把日志变成用户能看懂的话。"}\n```'
  assert.deepEqual(parseSummaryResponse(raw), {
    taskKey: normalizeTaskKey('实现 进度播报。'),
    text: '我正在分析 怎样把日志变成用户能看懂的话。',
  })
  assert.equal(normalizeTaskKey('编写自然语言摘要器。'), normalizeTaskKey(' 编写 自然语言 摘要器 '))
  assert.equal(parseSummaryResponse('我正在思考下一步怎么做，这不是 JSON。'), null)
  assert.equal(parseSummaryResponse('{"task":"","summary":"我正在推进工作。"}'), null)
  assert.equal(parseSummaryResponse('{"task":"一个任务","summary":"   "}'), null)
  assert.equal(parseSummaryResponse('{"task":"一个任务","summary":42}'), null)
  assert.equal(parseSummaryResponse('{"task":"一个任务","summary":"x"}'), null)
  const long = parseSummaryResponse(JSON.stringify({ task: '一个任务', summary: `${'我正在核对结果。'.repeat(200)}` }))
  assert.ok(long !== null)
  assert.ok(long.text.length <= SUMMARY_MAX_LENGTH)
  assert.equal(long.text.includes('\n'), false)
})

test('prompt includes actual requests, visible work and live context with a strict no-copy instruction', () => {
  const report = reportFor({
    ...startTurn(0),
    phase: 'thinking', step: 1,
  }, 60_000, { taskKey: '实现进度摘要器', text: '我已经确认了需要改造的进度卡片和定时逻辑。' })
  let state = {
    ...parseProgressState(foldProgress(startTurn(0), event('step/start', { turn: 1, step: 1 }, 10))),
    reportCount: 1, lastReportAt: 60_000, lastReportedTaskKey: report.taskKey,
    intervalMs: 120_000, nextReportAt: 180_000, phase: 'tool', pending: ['pending'],
  }
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 }, time: 0 },
    { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '我希望进度告诉我在思考什么，不要只显示心跳。' }], source: { kind: 'user' } }, time: 1 },
    { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: 'synthetic reminder must not be a request' }], source: { kind: 'runtime-context' } }, time: 2 },
    { seq: 4, type: 'todo/write', data: { todos: [{ content: '改造摘要器', status: 'completed' }, { content: '验证真实界面效果', status: 'in_progress' }] }, time: 10 },
    { seq: 5, type: RECORD_TYPE, data: report, time: 60_000 },
    { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'RAW_REASONING_MUST_NOT_BE_TIMELINE' }, { type: 'text', text: '我已经完成摘要器改造，接下来准备验证界面里的实际显示。' }] } }, time: 61_000 },
    { seq: 7, type: 'tool/call', data: { callId: 'call-1', name: 'pwsh', arguments: '{"description":"运行进度汇报回归测试","command":"using secret-token-123"}' }, time: 62_000 },
    { seq: 8, type: 'tool/result', data: { message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: '测试全部通过：18 项通过。' }] } }, time: 63_000 },
    { seq: 9, type: 'tool/call', data: { callId: 'call-2', name: 'read', arguments: '{"path":"src/reporter.js"}' }, time: 64_000 },
    { seq: 10, type: 'user/message', data: { content: [{ type: 'text', text: '请确保同样任务时不要每步重置计时。' }], source: { kind: 'user' } }, time: 65_000 },
  ]
  const live = { now: 121_000, reasoning: '我在想应该怎样把新文案放进卡片并避免泄露原文。', output: '正在准备最终说明。', pendingActions: ['读取文件 src/reporter.js'] }
  const digest = collectProgressDigest(events, state, live)
  assert.deepEqual(digest.requests, ['我希望进度告诉我在思考什么，不要只显示心跳。', '请确保同样任务时不要每步重置计时。'])
  assert.equal(digest.requests.some((text) => text.includes('synthetic reminder')), false)
  assert.deepEqual(digest.todos, [{ content: '改造摘要器', status: 'completed' }, { content: '验证真实界面效果', status: 'in_progress' }])
  assert.equal(digest.elapsedText, '02:01')
  assert.equal(digest.lastReport.text, report.text)
  const timeline = digest.timeline.join('\n')
  assert.match(timeline, /我已经完成摘要器改造/)
  assert.match(timeline, /运行命令：运行进度汇报回归测试/)
  assert.match(timeline, /测试全部通过：18 项通过/)
  assert.match(timeline, /正在执行：读取文件 src\/reporter\.js/)
  assert.equal(timeline.includes('secret-token-123'), false)
  assert.equal(timeline.includes('RAW_REASONING_MUST_NOT_BE_TIMELINE'), false)
  assert.equal(timeline.includes('synthetic reminder'), false)
  assert.equal(digest.reasoning, live.reasoning)
  assert.equal(digest.output, live.output)
  assert.deepEqual(digest.pendingActions, ['读取文件 src/reporter.js'])

  const prompt = buildSummaryPrompt(digest)
  assert.match(prompt, /验证真实界面效果/)
  assert.match(prompt, /上次汇报/)
  assert.match(prompt, /实现进度播报|实现进度摘要器/)
  assert.match(prompt, /严禁照抄/)
  assert.match(prompt, /我在想应该怎样把新文案放进卡片/)
  assert.match(prompt, /任务计划/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /逐字沿用上次的 task/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /不要用“正在思考：”后接一段原文摘录/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /只输出一个 JSON 对象/)
  // A report must be independently readable: goal, completed progress, live
  // work, and (only when supported) an issue or next step. Keep the structure
  // as a natural paragraph rather than a rigid bullet template.
  assert.match(SUMMARY_SYSTEM_PROMPT, /用户要实现什么目标/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /已经完成了哪些实质进展/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /此刻正在思考或推进什么/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /目标与背景 → 最近已完成的进展 → 此刻正在做的事 → 当前问题或下一步/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /没有依据时不要硬凑问题或下一步/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /不要写标题、分点或固定模板腔/)
  assert.match(SUMMARY_SYSTEM_PROMPT, /不要编造故障、阻塞或风险/)
})

test('fallback wording is readable and cautious, and keeps the previous semantic task for backoff', () => {
  const state = {
    ...startTurn(0), phase: 'thinking', step: 1,
    reportCount: 1, lastReportAt: 60_000, lastReportedTaskKey: '实现进度摘要器',
    intervalMs: 120_000, nextReportAt: 180_000,
  }
  const digest = collectProgressDigest([], state, { now: 70_000 })
  digest.todos = [{ content: '验证自然语言汇报在真实会话中的显示效果', status: 'in_progress' }]
  const fallback = buildFallbackSummary(digest, state)
  assert.equal(fallback.degraded, true)
  assert.equal(fallback.taskKey, '实现进度摘要器')
  assert.match(fallback.text, /验证自然语言汇报/)
  assert.equal(fallback.text.includes('正在思考：'), false)
  const first = buildFallbackSummary({ ...digest, todos: [] }, { ...state, lastReportedTaskKey: null, reportCount: 0, lastReportAt: null })
  assert.equal(first.degraded, true)
  assert.ok(first.text.length > 15)
  assert.ok(first.text.length <= 600)
  assert.notEqual(first.taskKey, '')
})

test('summary effort chooses the lightest advertised reasoning setting', () => {
  assert.equal(chooseSummaryEffort({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }, { id: 'off' }] } }), 'off')
  assert.equal(chooseSummaryEffort({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }], defaultEffort: 'high' } }), 'low')
  assert.equal(chooseSummaryEffort({ reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }), 'high')
  assert.equal(chooseSummaryEffort({ reasoning: { efforts: [{ id: 'high' }, { id: 'medium' }] } }), 'high')
  assert.equal(chooseSummaryEffort({}), undefined)
})

test('report data parser enforces a bounded, self-consistent record', () => {
  const state = startTurn(0)
  const good = reportFor(state, 60_000)
  assert.deepEqual(parseReportData(good), good)
  assert.equal(readReportData({ ...good, taskKey: 42 }), null)
  for (const bad of [
    null, [], { ...good, id: 'bad id' }, { ...good, text: ' ' }, { ...good, text: 'x'.repeat(601) },
    { ...good, phase: 'processing' }, { ...good, elapsedMs: -1 }, { ...good, intervalMs: 60_001 },
    { ...good, nextReportAt: 120_001 }, { ...good, turn: 0 }, { ...good, step: 0 },
    { ...good, intervalMs: 120_000 }, { ...good, index: 0 }, { ...good, taskKey: '' },
  ]) assert.throws(() => parseReportData(bad), /progressHeartbeat:/)
})

test('report log projection keeps chronological valid records, ignores noise and enforces the limit', () => {
  let log = initProgressReportLog()
  assert.equal(REPORT_LOG_VERSION, 2)
  assert.deepEqual(log, { version: REPORT_LOG_VERSION, reports: [], questions: [] })
  assert.deepEqual(parseProgressReportLog(log), log)
  assert.equal(progressReportLogProjection.key, REPORT_LOG_KEY)
  assert.equal(progressReportLogProjection.wire.summary, false)
  assert.equal(progressReportLogProjection.stateVersion, REPORT_LOG_VERSION)
  assert.deepEqual(progressReportLogProjection.wire.view(log), log)

  const state = startTurn(0)
  const first = reportFor(state, 60_000)
  log = foldProgressReportLog(log, event(RECORD_TYPE, first, 60_000))
  assert.deepEqual(log.reports, [{ ...first, requestId: null }])
  assert.equal(log.questions.length, 0)
  assert.strictEqual(foldProgressReportLog(log, event(RECORD_TYPE, first, 70_000)), log)
  assert.strictEqual(foldProgressReportLog(log, event(RECORD_TYPE, { ...first, text: ' ' }, 70_000)), log)
  assert.strictEqual(foldProgressReportLog(log, event('unrelated', {}, 70_000)), log)
  assert.strictEqual(foldProgressReportLog(log, null), log)
  assert.strictEqual(foldProgressReportLog(log, event('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'reminder' }] }, 70_000)), log)
  assert.strictEqual(foldProgressReportLog(log, event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '  \n ' }] }, 70_000)), log)

  const after = withReport(state, 60_000)
  const second = reportFor(after, 180_000)
  log = foldProgressReportLog(log, event(RECORD_TYPE, second, 180_000))
  assert.deepEqual(log.reports.map((entry) => entry.id), [first.id, second.id])
  assert.deepEqual(log.reports.map((entry) => entry.requestId), [null, null])

  const third = { ...second, id: 'ph-earlier', at: 100_000, nextReportAt: 160_000 }
  assert.strictEqual(foldProgressReportLog(log, event(RECORD_TYPE, third, 180_001)), log)

  let bounded = initProgressReportLog()
  let priorAt = 0
  for (let index = 1; index <= REPORT_LOG_LIMIT + 5; index += 1) {
    bounded = foldProgressReportLog(bounded, event('user/message', {
      source: { kind: 'user' }, content: [{ type: 'text', text: `问题 ${index}` }],
    }, index))
    const at = 60_000 + index * 60_000
    const report = { ...first, id: `ph-bound-${index}`, at, nextReportAt: at + first.intervalMs, index, elapsedMs: at }
    bounded = foldProgressReportLog(bounded, event(RECORD_TYPE, report, at))
    priorAt = at
  }
  assert.equal(bounded.reports.length, REPORT_LOG_LIMIT)
  assert.equal(bounded.reports[0].id, 'ph-bound-6')
  assert.equal(bounded.reports.at(-1).id, `ph-bound-${REPORT_LOG_LIMIT + 5}`)
  assert.equal(bounded.reports.at(-1).at, priorAt)
  assert.equal(bounded.reports[0].requestId, 6)
  assert.equal(bounded.reports.at(-1).requestId, REPORT_LOG_LIMIT + 5)
  assert.equal(bounded.questions.length, REPORT_LOG_LIMIT)
  assert.equal(bounded.questions[0].id, 6)
  assert.equal(bounded.questions[0].text, '问题 6')
  assert.equal(bounded.questions.at(-1).id, REPORT_LOG_LIMIT + 5)
  assert.deepEqual(parseProgressReportLog(bounded), bounded)

  const last = bounded.reports.at(-1)
  for (const bad of [
    null, [], { ...bounded, version: REPORT_LOG_VERSION + 1 }, { ...bounded, reports: {} }, { ...bounded, questions: {} },
    { ...bounded, reports: [...bounded.reports.slice(0, -1), last, last] },
    { ...bounded, reports: [last, ...bounded.reports.slice(0, -1)] },
    { ...bounded, reports: [...bounded.reports, last] },
    { ...bounded, reports: [{ ...last, text: '' }] },
    { ...bounded, reports: [{ ...last, requestId: 999 }] },
    { ...bounded, reports: [...bounded.reports.slice(0, -1), { ...last, requestId: null }] },
    { ...bounded, reports: bounded.reports.map((entry, index) => index === 2 ? { ...entry, requestId: 6 } : entry) },
    { ...bounded, questions: [...bounded.questions.slice(0, -1), bounded.questions[0]] },
    { ...bounded, questions: [...bounded.questions.slice(0, -1), { ...bounded.questions.at(-1), text: ' 未归一化 ' }] },
    { ...bounded, questions: [...bounded.questions.slice(0, -1), { ...bounded.questions.at(-1), attachments: -1 }] },
    { ...bounded, questions: [...bounded.questions.slice(0, -1), { ...bounded.questions.at(-1), text: '字'.repeat(REQUEST_PREVIEW_MAX_LENGTH + 1) }] },
  ]) assert.throws(() => parseProgressReportLog(bad), /progressHeartbeat:/)
})

test('report history follows real user questions across steps, turns and steering, with bounded prompt previews', () => {
  let log = initProgressReportLog()
  const first = reportFor(startTurn(0), 60_000)
  const reportAt = (number) => {
    const at = 50_000 + number * 60_000
    return { ...first, id: `ph-question-${number}`, at, nextReportAt: at + BASE_INTERVAL_MS, index: number, elapsedMs: at }
  }
  const user = (content, time = 1) => event('user/message', { source: { kind: 'user' }, content }, time)
  const add = (entry) => { log = foldProgressReportLog(log, entry) }

  assert.deepEqual(readUserQuestion({
    source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'injected reminder' }],
  }), null)
  assert.deepEqual(readUserQuestion({ source: { kind: 'user' }, content: '  ' }), null)
  assert.equal(readUserQuestion({
    source: { kind: 'user' }, content: Array.from({ length: 10_002 }, () => ({ type: 'image' })),
  }).attachments, 10_000)
  add(event('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'not a question' }] }))
  add(event('user/message', { source: { kind: 'goal' }, content: [{ type: 'text', text: 'automatic goal' }] }))
  assert.equal(log.questions.length, 0)

  add(user([{ type: 'text', text: '  第一问\n  保留   空格  ' }]))
  assert.deepEqual(log.questions, [{ id: 1, text: '第一问 保留 空格', attachments: 0, truncated: false }])
  add(event(RECORD_TYPE, reportAt(1), reportAt(1).at))
  add(event(RECORD_TYPE, reportAt(2), reportAt(2).at))
  assert.deepEqual(log.reports.map((entry) => entry.requestId), [1, 1])

  // A steering message inside the same DSH turn starts a new question.
  add(user([
    { type: 'text', text: '追加问题' },
    { type: 'image', data: 'never persisted' },
    { type: 'file', data: 'never persisted' },
  ]))
  assert.deepEqual(log.questions.at(-1), { id: 2, text: '追加问题', attachments: 2, truncated: false })
  add(event(RECORD_TYPE, reportAt(3), reportAt(3).at))
  assert.equal(log.reports.at(-1).requestId, 2)
  assert.equal(JSON.stringify(log).includes('never persisted'), false, 'attachment payloads never enter the log projection')

  // An automatic goal continuation starts another turn but no new user question.
  add(event('turn/start', { turn: 9 }, reportAt(3).at + 1))
  add(event('user/message', { source: { kind: 'goal' }, content: [{ type: 'text', text: 'continue automatically' }] }))
  add(event(RECORD_TYPE, reportAt(4), reportAt(4).at))
  assert.equal(log.reports.at(-1).requestId, 2)
  assert.equal(log.questions.length, 2)

  // A screenshot-only message is still a distinct question in the history.
  add(user([{ type: 'image', data: 'never persisted either' }]))
  assert.deepEqual(log.questions.at(-1), { id: 3, text: '', attachments: 1, truncated: false })
  add(event(RECORD_TYPE, reportAt(5), reportAt(5).at))
  assert.equal(log.reports.at(-1).requestId, 3)

  // Whitespace is normalized before a Unicode-safe preview is clipped.
  const long = `长文\n${'😀'.repeat(250)}`
  add(user([{ type: 'text', text: long }]))
  const clipped = log.questions.at(-1)
  assert.equal(clipped.id, 4)
  assert.equal(clipped.truncated, true)
  assert.equal(Array.from(clipped.text).length, REQUEST_PREVIEW_MAX_LENGTH)
  assert.ok(clipped.text.startsWith('长文 😀'))
  assert.equal(clipped.text.includes('\uFFFD'), false)
  assert.equal(clipped.attachments, 0)
  add(event(RECORD_TYPE, reportAt(6), reportAt(6).at))
  assert.equal(log.reports.at(-1).requestId, 4)
  assert.deepEqual(parseProgressReportLog(log), log)

  // A malformed old checkpoint is safely replaced rather than crashing the fold.
  const rebuilt = foldProgressReportLog({ version: 1, reports: [{ id: 'old' }] }, event(RECORD_TYPE, reportAt(1), reportAt(1).at))
  assert.deepEqual(rebuilt, { version: REPORT_LOG_VERSION, reports: [{ ...reportAt(1), requestId: null }], questions: [] })
})

test('host apply registers the projection, wires the reporter and disposes its timers', async () => {
  const definitions = []
  let effect
  const handlers = new Map()
  const ctx = {
    sessionProjections: { register: async (definition) => definitions.push(definition) },
    sessions: { list: () => [] },
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    effect(fn, label) { effect = { dispose: fn(), label } },
    logger: { warn() {} },
  }
  await apply(ctx)
  assert.deepEqual(definitions, [progressHeartbeatProjection, progressReportLogProjection])
  assert.equal(typeof handlers.get('session/event'), 'function')
  assert.equal(typeof handlers.get('agent/assistant-stream'), 'function')
  assert.equal(typeof effect.dispose, 'function')
  effect.dispose()
  assert.equal(handlers.size, 0)
})

test('browser artifact registers only the localized conversation-view tab and has no chat or model path', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let loaded
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition } } },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.equal(loaded.id, 'dsh-plugin-progress-heartbeat')
  const client = loaded.factory((name) => {
    assert.equal(name, 'react')
    return { createElement() {}, useState() {}, useEffect() {} }
  })
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale'])
  const localeRegistrations = []
  const effects = []
  const slots = []
  const ctx = {
    effect(fn, label) { effects.push({ label, dispose: fn() }) },
    locale: {
      register(ns, dicts) { localeRegistrations.push({ ns, dicts }); return () => {} },
      bind(ns) { return (key) => key },
      subscribe() { return () => {} },
      getSnapshot() { return { revision: 0 } },
    },
    slots: {
      inject(name, fn) { assert.equal(name, 'conversation.view'); fn() },
      register(options, component) { slots.push({ options, component }); return () => {} },
    },
  }
  client.apply(ctx)
  assert.equal(localeRegistrations.length, 1)
  assert.equal(localeRegistrations[0].ns, 'progressHeartbeat')
  assert.deepEqual(Object.keys(localeRegistrations[0].dicts), ['zh', 'en'])
  assert.deepEqual(slots.map((entry) => entry.options.name), ['conversation.view'])
  const tab = slots[0]
  assert.equal(tab.options.id, 'progress-heartbeat')
  assert.equal(tab.options.order, 10)
  assert.equal(tab.options.locale, 'progressHeartbeat')
  assert.equal(tab.options.label(), 'tabLabel')
  assert.equal(tab.component.displayName, 'ProgressReportView')
  assert.deepEqual(effects.map((entry) => entry.label), ['progress-heartbeat: locale'])
  for (const entry of effects) assert.equal(typeof entry.dispose, 'function')
  for (const forbidden of ['conversation.chat.node', 'conversation.composer.dock', 'uiConversation', 'on(\'session/event\'', 'fetch(', 'XMLHttpRequest', 'appendRecord']) {
    assert.equal(source.includes(forbidden), false, `browser artifact must not use ${forbidden}`)
  }
})

test('the private summarizer calls llm once with the current route, low reasoning, no tools and a schema-only reply', async () => {
  const streamOptions = []
  let preparedConfig = null
  let preparedSignal = null
  let configureResult = null
  const agentState = new Map()
  const selection = { provider: 'test-provider', model: 'test-fast-model', reasoningEffort: 'high' }
  const agent = { model: { current: () => selection } }
  const llm = {
    async prepareCall(config, signal, configure) {
      preparedConfig = config
      preparedSignal = signal
      configureResult = configure({ maxTokens: config.maxTokens }, {
        reasoning: { efforts: [{ id: 'high' }, { id: 'low' }, { id: 'off' }], defaultEffort: 'high' },
      })
      return {
            config: configureResult,
        async *stream(options) {
          streamOptions.push(options)
          yield { type: 'text-delta', text: '{"task":"实现进度摘要器",' }
          yield { type: 'text-delta', text: '"summary":"我正在核对摘要器的输出，确保它解释清楚了当前进展。"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const session = {
    id: 'session-1',
    snapshotEvents: () => [
      event('turn/start', { turn: 1 }, 0),
      { type: 'user/message', seq: 2, time: 1, data: { content: [{ type: 'text', text: '请让进度汇报更易懂。' }], source: { kind: 'user' } } },
    ],
  }
  const ctx = { get(name) { return { llm, agents: { get: (id) => agentState.get(id) }, agentDefaultModel: { currentSelection: () => selection } }[name] } }
  const state = { ...startTurn(0), phase: 'thinking', step: 1 }
  const live = { now: 60_000, reasoning: '思考草稿', output: '', pendingActions: [] }
  const controller = new AbortController()
  const result = await summarizeProgress(ctx, session, state, live, controller.signal)
  assert.deepEqual(result, { taskKey: normalizeTaskKey('实现进度摘要器'), text: '我正在核对摘要器的输出，确保它解释清楚了当前进展。' })
  assert.equal(preparedConfig.provider, 'test-provider')
  assert.equal(preparedConfig.model, 'test-fast-model')
  assert.equal(preparedConfig.maxTokens, 1000)
  assert.equal(configureResult.reasoningEffort, 'off')
  assert.equal(streamOptions.length, 1)
  const options = streamOptions[0]
  assert.equal(options.provider, undefined, 'the prepared config already carries the route; it is not duplicated')
  assert.equal(options.model, undefined)
  assert.equal(options.purpose, 'progress-heartbeat')
  assert.equal(options.sessionId, 'session-1')
  assert.equal(options.system, SUMMARY_SYSTEM_PROMPT)
  assert.equal('tools' in options, false)
  assert.equal(options.reasoningEffort, 'off')
  assert.match(options.messages[0].content[0].text, /请让进度汇报更易懂/)
  assert.match(options.messages[0].content[0].text, /思考草稿/)
  assert.ok(preparedSignal instanceof AbortSignal)
  assert.equal(preparedSignal, controller.signal)

  const fallbackCtx = { get(name) { return { llm, agents: { get: () => undefined }, agentDefaultModel: { currentSelection: () => selection } }[name] } }
  assert.deepEqual(resolveSummaryRoute(fallbackCtx, 'unknown'), { provider: 'test-provider', model: 'test-fast-model' })
  assert.throws(() => resolveSummaryRoute({ get: () => undefined }, 's'), /no model route/)
})

test('the summarizer rejects prose, malformed responses and error finishes instead of showing raw model text', async () => {
  const makeCtx = (chunks) => {
    const llm = {
      async prepareCall() {
        return {
          config: {},
          async *stream() { for (const chunk of chunks) yield chunk },
        }
      },
    }
    return {
      get(name) {
        if (name === 'llm') return llm
        if (name === 'agents') return { get: () => ({ model: { current: () => ({ provider: 'p', model: 'm' }) } }) }
        return undefined
      },
    }
  }
  const session = { id: 's', snapshotEvents: () => [event('turn/start', { turn: 1 }, 0)] }
  const state = startTurn(0)
  const live = { now: 60_000 }
  await assert.rejects(
    () => summarizeProgress(makeCtx([{ type: 'text-delta', text: '我还在思考下一步。' }, { type: 'finish', reason: { kind: 'stop' } }]), session, state, live),
    /invalid JSON/,
  )
  await assert.rejects(
    () => summarizeProgress(makeCtx([{ type: 'finish', reason: { kind: 'error', failure: { message: 'provider unavailable' } } }]), session, state, live),
    /request failed: provider unavailable/,
  )
  await assert.rejects(
    () => summarizeProgress(makeCtx([{ type: 'finish', reason: { kind: 'tool-calls' } }]), session, state, live),
    /unexpectedly requested a tool/,
  )
  await assert.rejects(
    () => summarizeProgress(makeCtx([{ type: 'text-delta', text: '{"task":"a","summary":"我正在处理这个问题。"}' }, { type: 'finish', reason: { kind: 'max-tokens' } }]), session, state, live),
    /cut off/,
  )
})

/** Deterministic one-timer-at-a-time scheduler for the runtime tests. */
class FakeClock {
  constructor(now = 0) { this.now = now; this.nextId = 1; this.timers = new Map() }
  setTimeout(fn, ms) { const id = this.nextId++; this.timers.set(id, { fn, due: this.now + ms }); return id }
  clearTimeout(id) { this.timers.delete(id) }
  async advance(ms) {
    const target = this.now + ms
    for (;;) {
      let pick = null
      for (const [id, timer] of this.timers) if (timer.due <= target && (pick === null || timer.due < pick.timer.due)) pick = { id, timer }
      if (!pick) break
      this.timers.delete(pick.id)
      this.now = pick.timer.due
      pick.timer.fn()
      await new Promise((resolve) => setImmediate(resolve))
    }
    this.now = Math.max(this.now, target)
  }
}

function runtimeFixture({ initialEvents = [], now = 0, summarize, timeoutMs, retryMs } = {}) {
  const clock = new FakeClock(now)
  const handlers = new Map()
  const events = [...initialEvents]
  let seq = events.length
  const writes = []
  const warnings = []
  const calls = []
  const session = { id: 's1', snapshotEvents: () => events }
  const ctx = {
    sessions: { list: () => [session] },
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) },
    logger: { warn(message) { warnings.push(message) } },
  }
  const reporter = new ProgressReporter(ctx, {
    now: () => clock.now,
    setTimer: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimer: (id) => clock.clearTimeout(id),
    summarize: summarize ?? (async (tracker, live) => {
      calls.push({ id: tracker.id, live, phase: tracker.state.phase })
      return { taskKey: normalizeTaskKey('实现进度播报'), text: '我正在把进度整理成容易理解的说明，现在已经确认了下一步的安排。' }
    }),
    timeoutMs, retryMs,
    appendRecord(target, type, data) {
      assert.equal(target, session)
      writes.push({ type, data })
      seq += 1
      const row = { type, data: structuredClone(data), seq, time: data.at, ignorable: true }
      events.push(row)
      handlers.get('session/event')?.(session, row)
      return seq
    },
  })
  reporter.start()
  const emit = (type, data = {}, time = clock.now) => {
    seq += 1
    const row = { type, data, seq, time }
    events.push(row)
    handlers.get('session/event')?.(session, row)
    return row
  }
  const stream = (frame) => handlers.get('agent/assistant-stream')?.({ agent: { session }, frame })
  const state = () => reporter.trackers.get('s1')?.state
  return { clock, reporter, events, writes, warnings, calls, session, handlers, emit, stream, state }
}

test('runtime publishes model-written updates at 1:00, 2:00 and 4:00 for the same semantic task', async () => {
  const f = runtimeFixture({ now: 1_000_000 })
  f.emit('turn/start', { turn: 1 }, 1_000_000)
  await f.clock.advance(59_999)
  assert.equal(f.writes.length, 0)
  await f.clock.advance(1)
  assert.equal(f.writes.length, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].phase, 'starting')
  assert.equal(f.writes[0].type, RECORD_TYPE)
  let report = parseReportData(f.writes[0].data)
  assert.equal(report.index, 1)
  assert.equal(report.at, 1_060_000)
  assert.equal(report.elapsedMs, 60_000)
  assert.equal(report.intervalMs, 60_000)
  assert.equal(report.nextReportAt, 1_120_000)
  assert.equal(report.text, '我正在把进度整理成容易理解的说明，现在已经确认了下一步的安排。')
  assert.equal('reasoning' in report, false)
  assert.equal(f.state().reportCount, 1)

  await f.clock.advance(59_999)
  assert.equal(f.writes.length, 1)
  await f.clock.advance(1)
  report = parseReportData(f.writes[1].data)
  assert.equal(report.index, 2)
  assert.equal(report.at, 1_120_000)
  assert.equal(report.intervalMs, 120_000)
  assert.equal(report.nextReportAt, 1_240_000)

  await f.clock.advance(119_999)
  assert.equal(f.writes.length, 2, 'an unchanged semantic task waits two full minutes')
  await f.clock.advance(1)
  assert.equal(f.writes.length, 3)
  assert.equal(f.writes[2].data.at, 1_240_000)
  assert.equal(f.writes[2].data.intervalMs, 120_000)
  assert.equal(f.writes[2].data.nextReportAt, 1_360_000)
})

test('runtime changes cadence only when the summarizer gives a new semantic task label', async () => {
  let reply = { taskKey: normalizeTaskKey('分析用户反馈'), text: '我正在分析你刚才的反馈，确认现有汇报为什么难以理解。' }
  const f = runtimeFixture({ summarize: async () => reply })
  f.emit('turn/start', { turn: 1 }, 0)
  await f.clock.advance(60_000)
  assert.equal(f.writes.at(-1).data.intervalMs, 60_000)
  await f.clock.advance(60_000)
  assert.equal(f.writes.at(-1).data.intervalMs, 120_000)
  assert.equal(f.state().nextReportAt, 240_000)

  // A reasoning step and a tool block during the wait do not touch the timer.
  f.emit('step/end', { turn: 1, step: 1 }, 125_000)
  f.emit('step/start', { turn: 1, step: 2 }, 126_000)
  f.emit('tool/call', { callId: 't', name: 'read', arguments: '{"path":"src/a.js"}' }, 127_000)
  assert.equal(f.state().nextReportAt, 240_000)
  await f.clock.advance(119_999)
  assert.equal(f.writes.length, 2)
  await f.clock.advance(1)
  assert.equal(f.writes.length, 3)

  reply = { taskKey: normalizeTaskKey('改写自然语言汇报'), text: '我已经确认了问题所在，现在开始把进度卡片改写成你容易理解的自然语言说明。' }
  await f.clock.advance(120_000)
  assert.equal(f.writes.at(-1).data.at, 360_000)
  assert.equal(f.writes.at(-1).data.intervalMs, 60_000)
  assert.equal(f.writes.at(-1).data.nextReportAt, 420_000)
  await f.clock.advance(60_000)
  assert.equal(f.writes.at(-1).data.at, 420_000)
  assert.equal(f.writes.at(-1).data.intervalMs, 120_000)
  assert.equal(f.writes.at(-1).data.nextReportAt, 540_000)
})

test('runtime passes only the current steps visible work and ephemeral tail to the summary model', async () => {
  let seen
  const f = runtimeFixture({ summarize: async (tracker, live) => {
    seen = { ...live, phase: tracker.state.phase, pending: tracker.state.pending.slice(), text: live.reasoning }
    return { taskKey: '实现自然语言汇报', text: '我正在根据刚才的执行结果整理进度，并准备继续验证。' }
  } })
  f.emit('turn/start', { turn: 1 }, 0)
  f.emit('step/start', { turn: 1, step: 1 }, 100)
  f.stream({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  f.stream({ type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 101, chunk: { type: 'reasoning-delta', text: '我在分析：怎样让进度说明更具体。' } })
  f.emit('assistant/message', { turn: 1, step: 1 }, 102)
  f.emit('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"path":"src/app.js"}' }, 200_000)
  f.stream({ type: 'chunk', attemptId: 'old-attempt', revision: 1, index: 1, time: 200_001, chunk: { type: 'reasoning-delta', text: '过期推理不应出现' } })
  await f.clock.advance(60_000)
  assert.equal(f.writes.length, 1)
  assert.equal(seen.phase, 'tool')
  assert.deepEqual(seen.pending, ['c1'])
  assert.deepEqual(seen.pendingActions, ['读取文件 src/app.js'])
  assert.equal(seen.reasoning, '我在分析：怎样让进度说明更具体。')
  assert.equal(seen.reasoning.includes('过期推理'), false)
  assert.ok(seen.now >= 60_000)
  assert.equal(f.writes[0].data.text, '我正在根据刚才的执行结果整理进度，并准备继续验证。')
  assert.equal(f.writes[0].data.text.includes('我在分析：'), false)
})

test('runtime keeps one request in flight, ignores step changes for timing, and resumes on completion', async () => {
  let resolveSummary
  let requestSignal
  let requestCount = 0
  const f = runtimeFixture({
    summarize: (tracker, live, signal) => {
      requestCount += 1
      requestSignal = signal
      return new Promise((resolve) => { resolveSummary = resolve })
    },
  })
  f.emit('turn/start', { turn: 1 }, 0)
  assert.equal(f.clock.timers.size, 1)
  await f.clock.advance(60_000)
  assert.equal(requestCount, 1)
  assert.equal(f.writes.length, 0)
  assert.equal(f.state().nextReportAt, 60_000)
  f.emit('step/end', { turn: 1, step: 1 }, 61_000)
  f.emit('step/start', { turn: 1, step: 2 }, 62_000)
  f.emit('tool/call', { callId: 'c', name: 'read' }, 63_000)
  assert.equal(f.clock.timers.size, 0, 'no second timer may be armed while the summary request is in flight')
  assert.equal(f.state().nextReportAt, 60_000, 'the in-flight request did not get rescheduled by activity')
  await f.clock.advance(600_000)
  assert.equal(requestCount, 1)
  assert.equal(f.writes.length, 0)
  resolveSummary({ taskKey: '整理进度说明', text: '我正在说明这个阶段的进展，并确认接下来还需要验证什么。' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.writes.length, 1)
  assert.equal(requestCount, 1)
  assert.equal(requestSignal.aborted, false)
  assert.equal(f.writes[0].data.at, 660_000, 'a late model reply is anchored at its real publication time')
  assert.equal(f.writes[0].data.intervalMs, 60_000)
  assert.equal(f.writes[0].data.nextReportAt, 720_000)
  assert.equal(f.clock.timers.size, 1)
})

test('a failed summary attempt retries briefly, then publishes cautious natural wording rather than raw material', async () => {
  let callsCount = 0
  const f = runtimeFixture({
    summarize: async () => {
      callsCount += 1
      if (callsCount <= 2) throw new Error('summary provider unavailable')
      return { taskKey: '验证自然语言汇报', text: '我已经完成了对摘要生成过程的修复，现在正在验证它能否在真实对话里稳定显示。' }
    },
    retryMs: 10_000,
  })
  f.emit('turn/start', { turn: 1 }, 0)
  f.emit('todo/write', { todos: [{ content: '验证自然语言汇报', status: 'in_progress' }] }, 1)
  await f.clock.advance(60_000)
  assert.equal(callsCount, 1)
  assert.equal(f.writes.length, 0)
  assert.equal(f.state().nextReportAt, 60_000)
  const tracker = f.reporter.trackers.get('s1')
  assert.equal(tracker.retryAt, 70_000)
  await f.clock.advance(9_999)
  assert.equal(callsCount, 1)
  await f.clock.advance(1)
  assert.equal(callsCount, 2)
  assert.equal(f.writes.length, 1)
  const fallback = parseReportData(f.writes[0].data)
  assert.equal(fallback.at, 70_000)
  assert.equal(fallback.nextReportAt, 130_000, 'a reused semantic task label still backs off after a fallback')
  assert.match(fallback.text, /验证自然语言汇报/)
  assert.match(fallback.text, /目前仍在推进/)
  assert.equal(fallback.text.includes('summary provider unavailable'), false)
  assert.equal(fallback.text.includes('正在思考：'), false)
  assert.equal(f.warnings.length, 2)

  await f.clock.advance(59_999)
  assert.equal(callsCount, 2)
  await f.clock.advance(1)
  assert.equal(callsCount, 3)
  assert.equal(f.writes.length, 2)
  assert.equal(f.writes[1].data.at, 130_000)
  assert.equal(f.writes[1].data.intervalMs, 120_000, 'the model reused the fallback task label, so cadence backs off')
  assert.match(f.writes[1].data.text, /我已经完成了对摘要生成过程的修复/)
})

test('a summary timeout aborts its request and follows the bounded retry path', async () => {
  let callsCount = 0
  const f = runtimeFixture({
    timeoutMs: 20,
    retryMs: 5_000,
    summarize: (_tracker, _live, signal) => {
      callsCount += 1
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
      })
    },
  })
  f.emit('turn/start', { turn: 1 }, 0)
  await f.clock.advance(60_000)
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.equal(callsCount, 1)
  assert.equal(f.writes.length, 0)
  const tracker = f.reporter.trackers.get('s1')
  assert.equal(tracker.retryAt, 65_000)
  await f.clock.advance(5_000)
  await new Promise((resolve) => setTimeout(resolve, 65))
  assert.equal(callsCount, 2)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.writes.length, 1, 'after two failed attempts a readable fallback is published')
  assert.match(f.writes[0].data.text, /我还在分析|我正在|目前还在/)
  assert.equal(f.writes[0].data.at, 65_000)
  assert.equal(f.reporter.trackers.get('s1').busy, false)
})

test('ending a turn or disposing aborts an in-flight summary and prevents a late write', async () => {
  const signals = []
  let release
  const f = runtimeFixture({
    summarize: (_tracker, _live, signal) => {
      signals.push(signal)
      return new Promise((resolve) => { release = resolve })
    },
  })
  f.emit('turn/start', { turn: 1 }, 0)
  await f.clock.advance(60_000)
  assert.equal(signals.length, 1)
  f.emit('turn/end', { turn: 1 }, 60_500)
  assert.equal(signals[0].aborted, true)
  assert.equal(f.reporter.trackers.size, 0)
  assert.equal(f.clock.timers.size, 0)
  release({ taskKey: '完成', text: '这是一条不应该出现的迟到进度汇报。' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.writes.length, 0)

  await f.clock.advance(40_000)
  f.emit('turn/start', { turn: 2 }, 100_000)
  await f.clock.advance(60_000)
  assert.equal(signals.length, 2)
  f.reporter.dispose()
  assert.equal(signals[1].aborted, true)
  assert.equal(f.reporter.trackers.size, 0)
  assert.equal(f.clock.timers.size, 0)
  release({ taskKey: '完成', text: '这也是一条不应该出现的迟到进度汇报。' })
  await f.clock.advance(300_000)
  assert.equal(f.writes.length, 0)
})

test('a report append race after a turn ends is never written as a late report', async () => {
  const f = runtimeFixture({
    summarize: async () => {
      f.emit('turn/end', { turn: 1 }, 60_500)
      return { taskKey: '验证', text: '这是一条不该写入的汇报，因为请求返回时本轮已经结束了。' }
    },
  })
  f.emit('turn/start', { turn: 1 }, 0)
  await f.clock.advance(60_000)
  assert.equal(f.writes.length, 0)
  assert.equal(f.reporter.trackers.size, 0)
})

test('a failed append keeps the semantic baseline and retries the new text after a short wait', async () => {
  const f = runtimeFixture()
  let failures = 1
  let calls = 0
  const originalWriter = f.reporter.appendRecord
  const originalSummary = f.reporter.summarize
  f.reporter.summarize = async (...args) => {
    calls += 1
    return { taskKey: '实现进度播报', text: `第 ${calls} 次生成的进度说明，用来确认失败后不会出现跳过或重复。` }
  }
  f.reporter.appendRecord = (...args) => {
    if (failures > 0) { failures -= 1; throw new Error('simulated write failure') }
    return originalWriter(...args)
  }
  assert.ok(originalSummary)
  f.emit('turn/start', { turn: 1 }, 0)
  await f.clock.advance(60_000)
  assert.equal(f.writes.length, 0)
  assert.equal(f.state().reportCount, 0)
  assert.equal(f.state().nextReportAt, 60_000)
  const tracker = f.reporter.trackers.get('s1')
  assert.equal(tracker.retryAt, 70_000)
  await f.clock.advance(9_999)
  assert.equal(calls, 1)
  await f.clock.advance(1)
  assert.equal(calls, 2)
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].data.at, 70_000)
  assert.equal(f.writes[0].data.elapsedMs, 70_000)
  assert.equal(f.writes[0].data.intervalMs, 60_000)
  assert.equal(f.writes[0].data.nextReportAt, 130_000)
  assert.equal(f.state().reportCount, 1)
  assert.equal(tracker.retryAt, null)
})

test('hydration resumes an active turn from its semantic report baseline and rebuilt pending action', async () => {
  const initial = [
    event('turn/start', { turn: 1 }, 0),
    event('step/start', { turn: 1, step: 1 }, 10),
    event('tool/call', { turn: 1, step: 1, callId: 'a', name: 'read', arguments: '{"path":"src/a.js"}' }, 20),
    { type: RECORD_TYPE, time: 60_000, data: {
      id: 'ph-1-1-60000', text: '我已经确定了需要查看的文件，并准备继续核对实现细节。', phase: 'tool', at: 60_000,
      turn: 1, step: 1, elapsedMs: 60_000, index: 1, intervalMs: 60_000, nextReportAt: 120_000,
      taskKey: normalizeTaskKey('实现进度播报'),
    } },
  ]
  const f = runtimeFixture({ initialEvents: initial, now: 70_000 })
  assert.equal(f.state().phase, 'tool')
  assert.equal(f.state().reportCount, 1)
  assert.equal(f.reporter.trackers.get('s1').toolActions.get('a'), '读取文件 src/a.js')
  assert.equal(f.reporter.trackers.get('s1').dueAt, 120_000)
  await f.clock.advance(49_999)
  assert.equal(f.writes.length, 0)
  await f.clock.advance(1)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].live.pendingActions, ['读取文件 src/a.js'])
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].data.index, 2)
  assert.equal(f.writes[0].data.at, 120_000)
  assert.equal(f.writes[0].data.intervalMs, 120_000)
})

test('hydration ignores finished history and malformed reports, while a later turn still reports', async () => {
  const finished = [
    event('turn/start', { turn: 1 }, 0),
    event('step/start', { turn: 1, step: 1 }, 10),
    event('turn/end', { turn: 1 }, 20),
  ]
  const f = runtimeFixture({ initialEvents: finished, now: 30_000 })
  assert.equal(f.reporter.trackers.size, 0)
  assert.equal(f.clock.timers.size, 0)
  f.emit('turn/start', { turn: 2 }, 30_000)
  assert.equal(f.reporter.trackers.size, 1)
  await f.clock.advance(60_000)
  assert.equal(f.writes.length, 1)
  assert.equal(f.writes[0].data.turn, 2)
  f.reporter.dispose()

  const broken = runtimeFixture({ initialEvents: [
    event('turn/start', { turn: 1 }, 0),
    { type: RECORD_TYPE, time: 60_000, data: { id: 'bad', text: '', intervalMs: 1 } },
  ], now: 70_000 })
  assert.equal(broken.state().reportCount, 0)
  assert.equal(broken.state().nextReportAt, 60_000)
  broken.reporter.dispose()
})

test('dispose clears all timers, detaches listeners and prevents late reports', async () => {
  const f = runtimeFixture()
  f.emit('turn/start', { turn: 1 }, 0)
  assert.equal(f.handlers.size, 2)
  assert.equal(f.clock.timers.size, 1)
  f.reporter.dispose()
  assert.equal(f.handlers.size, 0)
  assert.equal(f.clock.timers.size, 0)
  assert.equal(f.reporter.trackers.size, 0)
  await f.clock.advance(600_000)
  assert.equal(f.writes.length, 0)
  f.reporter.dispose()
})
