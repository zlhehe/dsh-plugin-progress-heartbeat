import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { REPORT_LOG_KEY } from '../lib.js'
import {
  GO_HEARTBEAT_KEY,
  GO_PAGE_SIZE,
  buildPanelView,
  buildProgressGoData,
  clipChars,
  formatClock,
  formatCountdown,
  formatElapsed,
  formatReportCopy,
  installDshGo,
  liveHeartbeatText,
  normalizePage,
  words,
} from '../go.js'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = resolve(TEST_DIR, '..')
const TEST_HOST_PATH = resolve(PLUGIN_DIR, '..', '.research-tools', 'dsh-Go', 'sdk', 'plugin-kit', 'lib', 'testing.js')
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0)

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))

async function waitFor(predicate, message, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await delay(10)
  }
}

function report(index, overrides = {}) {
  return {
    id: `report-${index}`,
    text: `这一轮的具体进展 ${index}。`,
    phase: index % 2 === 0 ? 'thinking' : 'tool',
    at: NOW + index * 60_000,
    turn: 2,
    step: index,
    elapsedMs: index * 65_000,
    index,
    taskKey: 'task',
    intervalMs: 120_000,
    nextReportAt: NOW + index * 60_000 + 120_000,
    requestId: 11,
    ...overrides,
  }
}

function snapshotWithReports() {
  const reports = Array.from({ length: 14 }, (_, position) => {
    const index = position + 1
    return report(index, index <= 7 ? { requestId: 10, turn: 2 } : { requestId: 11, turn: 3 })
  })
  return {
    [GO_HEARTBEAT_KEY]: {
      active: true,
      phase: 'thinking',
      step: 12,
      startedAt: NOW - 60_000,
      nextReportAt: NOW + 60_000,
    },
    [REPORT_LOG_KEY]: {
      v: 2,
      reports,
      questions: [
        { id: 10, text: '第一问', attachments: 0, truncated: false },
        { id: 11, text: '第二问 😀', attachments: 2, truncated: true },
      ],
    },
  }
}

const reportBodies = (data) => data.reports.map((item) => item.children.filter((child) => child.type === 'text').at(-2).text)
const copiedRows = (data) => data.reports.flatMap((item) => (
  item.children
    .filter((child) => child.type === 'actions')
    .flatMap((child) => child.items)
))

test('DSH Go words follow locale prefix and fall back to Chinese', () => {
  assert.equal(words('zh-CN').copyLatest, '复制最新汇报')
  assert.equal(words('en-US').copyLatest, 'Copy latest report')
  assert.equal(words('EN_gb').older, 'Older reports')
  assert.equal(words('fr-FR').older, '更早的记录')
  assert.equal(words('en-US').reportMissing, 'That report is no longer available')
})

test('DSH Go text clipping counts Unicode code points', () => {
  assert.equal(clipChars('😀😀😀', 2), '😀😀')
  assert.equal(clipChars('进度汇报', 2), '进度')
  assert.equal(Array.from(clipChars('进度'.repeat(30), 24)).length, 24)
  assert.equal(clipChars('', 24), '')
})

test('DSH Go elapsed and countdown clocks round in the same direction as the countdown', () => {
  assert.equal(formatElapsed(0), '00:00')
  assert.equal(formatElapsed(59_999), '00:59')
  assert.equal(formatElapsed(60_000), '01:00')
  assert.equal(formatElapsed(3_600_000), '1:00:00')
  assert.equal(formatElapsed(90_061_000), '25:01:01')
  assert.equal(formatElapsed(-5), '00:00')
  assert.equal(formatElapsed('invalid'), '00:00')
  assert.equal(formatCountdown(1), '00:01')
  assert.equal(formatCountdown(60_000), '01:00')
  assert.equal(formatCountdown(60_001), '01:01')
  assert.equal(formatCountdown(0), '00:00')
  assert.equal(formatCountdown(-50), '00:00')
})

test('DSH Go live heartbeat explains the phase, step, elapsed time and next report', () => {
  const heartbeat = {
    active: true,
    phase: 'thinking',
    step: 12,
    startedAt: NOW - 60_000,
    nextReportAt: NOW + 60_000,
  }
  assert.equal(
    liveHeartbeatText(heartbeat, NOW, 'zh-CN'),
    '正在思考 · 第 12 步 · 已用时 01:00 · 距下次汇报 01:00',
  )
  assert.equal(
    liveHeartbeatText(heartbeat, NOW, 'en-US'),
    'Thinking · Step 12 · Elapsed 01:00 · Next report in 01:00',
  )
  assert.equal(
    liveHeartbeatText({ ...heartbeat, nextReportAt: NOW }, NOW, 'zh-CN'),
    '正在整理本次汇报… · 第 12 步 · 已用时 01:00',
  )
  assert.equal(
    liveHeartbeatText({ ...heartbeat, nextReportAt: NOW }, NOW, 'en-US'),
    'Preparing this report… · Step 12 · Elapsed 01:00',
  )
  assert.equal(liveHeartbeatText({ ...heartbeat, step: 0 }, NOW, 'zh-CN'), '正在思考 · 已用时 01:00 · 距下次汇报 01:00')
  assert.equal(liveHeartbeatText({ ...heartbeat, phase: 'unknown' }, NOW, 'zh-CN').startsWith('正在思考 · '), true)
  assert.equal(liveHeartbeatText({ ...heartbeat, active: false }, NOW, 'zh-CN'), '当前没有进行中的任务。')
  assert.equal(liveHeartbeatText({ ...heartbeat, active: false }, NOW, 'en-US'), 'No task is running.')
  assert.equal(liveHeartbeatText(null, NOW, 'zh-CN'), '当前没有进行中的任务。')
})

test('DSH Go panel uses a v2 timeline so full report bodies are not clipped like list subtitles', () => {
  const view = buildPanelView('zh-CN')
  assert.equal(view.v, 2)
  assert.equal(view.type, 'stack')
  assert.equal(view.children.length, 6)
  assert.equal(view.children[0].text, '任务运行时，约每分钟整理一次当前思考或操作；任务没有变化时，间隔自动放缓到 2 分钟。')
  assert.deepEqual(view.children[1], { type: 'callout', text: { $: 'data.live' }, tone: 'info' })
  assert.deepEqual(view.children[3], { type: 'timeline', items: { $: 'data.reports' } })
  assert.deepEqual(view.children[4], { type: 'actions', items: { $: 'data.actions' } })
  assert.equal(buildPanelView('en-US').children[0].text.startsWith('While a task runs'), true)
  assert.equal(buildPanelView('fr-FR').children[0].text.startsWith('任务运行时'), true)
})

test('DSH Go page normalization is bounded for empty, negative and oversized input', () => {
  assert.deepEqual(normalizePage(0, 0), { page: 0, pages: 1 })
  assert.deepEqual(normalizePage(5, 0), { page: 0, pages: 1 })
  assert.deepEqual(normalizePage(-5, 14), { page: 0, pages: 3 })
  assert.deepEqual(normalizePage(99, 14), { page: 2, pages: 3 })
  assert.deepEqual(normalizePage(Number.NaN, 14), { page: 0, pages: 3 })
  assert.deepEqual(normalizePage(13, GO_PAGE_SIZE + 1), { page: 1, pages: 2 })
})

test('DSH Go empty history gives a localized first-run state with no browser actions', () => {
  const zh = buildProgressGoData({}, NOW, 'zh-CN')
  assert.equal(zh.live, '当前没有进行中的任务。')
  assert.equal(zh.overview, '汇报记录 0 条')
  assert.deepEqual(zh.reports, [{
    label: '还没有进度汇报',
    children: [{ type: 'text', text: '任务开始运行后，第一条进度会显示在这里。', tone: 'muted' }],
  }])
  assert.deepEqual(zh.actions, [])

  const en = buildProgressGoData(null, NOW, 'en-US')
  assert.equal(en.live, 'No task is running.')
  assert.equal(en.overview, 'Reports: 0')
  assert.equal(en.reports[0].label, 'No progress reports yet')
  assert.deepEqual(en.actions, [])
})

test('DSH Go newest page shows six full reports in chronological order, newest last', () => {
  const snapshot = snapshotWithReports()
  const data = buildProgressGoData(snapshot, NOW, 'zh-CN')
  assert.equal(data.live, '正在思考 · 第 12 步 · 已用时 01:00 · 距下次汇报 01:00')
  assert.equal(data.overview, '汇报记录 14 条 · 第 1/3 页 · 最新在下方')
  assert.equal(data.reports.length, 6)
  assert.equal(data.reports[0].label, '第 11 次提问 · 当前 · 进度汇报 #9 · 正在执行')
  assert.deepEqual(data.reports[0].children[0], { type: 'text', text: '第二问 😀… 附件 2 个', tone: 'muted' })
  assert.equal(data.reports[0].children[1].text, '这一轮的具体进展 9。')
  assert.equal(data.reports[1].children[0].text, '这一轮的具体进展 10。')
  assert.deepEqual(copiedRows(data).map((item) => item.action.args.reportId), [
    'report-9', 'report-10', 'report-11', 'report-12', 'report-13', 'report-14',
  ])
  const last = data.reports.at(-1)
  assert.equal(last.label, '第 11 次提问 · 当前 · 进度汇报 #14 · 正在思考')
  assert.deepEqual(last.children.slice(0, 2), [
    { type: 'text', text: '这一轮的具体进展 14。' },
    { type: 'text', text: `${formatClock(snapshot[REPORT_LOG_KEY].reports[13].at)} · 已用时 15:10 · 第 14 步`, tone: 'muted' },
  ])
  assert.deepEqual(last.children[2], {
    type: 'actions',
    items: [{ label: '复制', action: { id: 'copy', args: { reportId: 'report-14' } }, icon: 'copy', style: 'plain' }],
  })
  assert.deepEqual(data.actions.map((action) => action.action), ['older', 'copy'])
  assert.deepEqual(data.actions[0], { label: '更早的记录', action: 'older', icon: 'history' })
  assert.deepEqual(data.actions[1], { label: '复制最新汇报', action: 'copy', icon: 'copy' })
})

test('DSH Go middle and oldest pages keep question boundaries and all navigation actions', () => {
  const snapshot = snapshotWithReports()
  const middle = buildProgressGoData(snapshot, NOW, 'zh-CN', 1)
  assert.equal(middle.overview, '汇报记录 14 条 · 第 2/3 页 · 最新在下方')
  assert.deepEqual(copiedRows(middle).map((item) => item.action.args.reportId), [
    'report-3', 'report-4', 'report-5', 'report-6', 'report-7', 'report-8',
  ])
  assert.equal(middle.reports.length, 6)
  assert.deepEqual(middle.reports.map((item) => item.label), [
    '第 10 次提问 · 进度汇报 #3 · 正在执行',
    '第 10 次提问 · 进度汇报 #4 · 正在思考',
    '第 10 次提问 · 进度汇报 #5 · 正在执行',
    '第 10 次提问 · 进度汇报 #6 · 正在思考',
    '第 10 次提问 · 进度汇报 #7 · 正在执行',
    '第 11 次提问 · 当前 · 进度汇报 #8 · 正在思考',
  ])
  assert.equal(middle.reports[0].children[0].text, '第一问')
  assert.equal(middle.reports[4].children[0].text, '这一轮的具体进展 7。')
  assert.equal(middle.reports[5].children[0].text, '第二问 😀… 附件 2 个')
  assert.equal(middle.reports[5].children[1].text, '这一轮的具体进展 8。')
  assert.equal(copiedRows(middle).at(-1).action.args.reportId, 'report-8')
  assert.deepEqual(middle.actions.map((action) => action.action), ['newer', 'older', 'latest', 'copy'])
  assert.deepEqual(middle.actions.slice(0, 3).map((action) => action.label), ['较新的记录', '更早的记录', '回到最新'])

  const oldest = buildProgressGoData(snapshot, NOW, 'zh-CN', 2)
  assert.equal(oldest.overview, '汇报记录 14 条 · 第 3/3 页 · 最新在下方')
  assert.deepEqual(copiedRows(oldest).map((item) => item.action.args.reportId), ['report-1', 'report-2'])
  assert.deepEqual(oldest.actions.map((action) => action.action), ['newer', 'latest', 'copy'])

  assert.deepEqual(buildProgressGoData(snapshot, NOW, 'zh-CN', 99).overview, oldest.overview)
  assert.deepEqual(copiedRows(buildProgressGoData(snapshot, NOW, 'zh-CN', -4)), copiedRows(buildProgressGoData(snapshot, NOW, 'zh-CN', 0)))
})

test('DSH Go grouped pages localize labels and fall back to turn groups for legacy reports', () => {
  const reports = [
    report(1, { requestId: null, turn: 2 }),
    report(2, { requestId: null, turn: 5 }),
    report(3, { requestId: 99, turn: 7 }),
  ]
  const snapshot = { [REPORT_LOG_KEY]: { reports, questions: [{ id: 10, text: '第一问', attachments: 0, truncated: false }] } }
  const zh = buildProgressGoData(snapshot, NOW, 'zh-CN')
  assert.deepEqual(zh.reports.map((item) => item.label), [
    '较早的汇报 · 第 2 轮 · 进度汇报 #1 · 正在执行',
    '较早的汇报 · 第 5 轮 · 进度汇报 #2 · 正在思考',
    '较早的汇报 · 第 7 轮 · 进度汇报 #3 · 正在执行',
  ])
  assert.deepEqual(zh.reports.map((item) => item.children[0].text), [
    '这一轮的具体进展 1。', '这一轮的具体进展 2。', '这一轮的具体进展 3。',
  ])
  assert.equal(copiedRows(zh).length, 3)

  const en = buildProgressGoData({ ...snapshot, [REPORT_LOG_KEY]: { reports: [report(1, { requestId: 10 })], questions: [{ id: 10, text: 'A question', attachments: 1, truncated: false }] } }, NOW, 'en-US')
  assert.equal(en.reports[0].label, 'Question 10 · current · Progress report #1 · Working')
  assert.deepEqual(en.reports[0].children[0], { type: 'text', text: 'A question Attachments: 1', tone: 'muted' })
  assert.equal(en.reports[0].children[1].text, '这一轮的具体进展 1。')
  assert.equal(en.actions.at(-1).label, 'Copy latest report')

  const noPreview = buildProgressGoData({ [REPORT_LOG_KEY]: { reports: [report(1, { requestId: 10 })], questions: [{ id: 10, text: '', attachments: 0, truncated: false }] } }, NOW, 'zh-CN')
  assert.equal(noPreview.reports[0].label, '第 10 次提问 · 当前 · 进度汇报 #1 · 正在执行')
  assert.equal(noPreview.reports[0].children[0].text, '这一轮的具体进展 1。')
})

test('DSH Go largest supported report page stays inside the bridge data budget', () => {
  const longText = '详细进展'.repeat(150)
  const longQuestion = '请处理这个问题'.repeat(40)
  const reports = Array.from({ length: 6 }, (_, position) => report(position + 1, {
    requestId: position + 1,
    text: longText,
    step: 1000 + position,
  }))
  const questions = reports.map((entry) => ({ id: entry.requestId, text: longQuestion, attachments: 10000, truncated: true }))
  const data = buildProgressGoData({ [REPORT_LOG_KEY]: { reports, questions } }, NOW, 'zh-CN')
  assert.equal(copiedRows(data).length, 6)
  assert.deepEqual(reportBodies(data).slice(0, 3), [longText, longText, longText])
  assert.equal(Buffer.byteLength(JSON.stringify(data), 'utf8') <= 32_768, true)
})

test('DSH Go copy text contains the report identity, body, elapsed and step in both languages', () => {
  const entry = report(5, { phase: 'tool' })
  const zh = formatReportCopy(entry, 'zh-CN')
  assert.equal(zh, [
    `进度汇报 #5 · 正在执行 · ${formatClock(entry.at)}`,
    entry.text,
    '已用时 05:25 · 第 5 步',
  ].join('\n'))
  const en = formatReportCopy(entry, 'en-US')
  assert.equal(en, [
    `Progress report #5 · Working · ${formatClock(entry.at)}`,
    entry.text,
    'Elapsed 05:25 · Step 5',
  ].join('\n'))
  assert.equal(formatReportCopy({ ...entry, at: 0, step: 0, elapsedMs: 0 }, 'zh-CN').split('\n')[0], `进度汇报 #5 · 正在执行 · ${formatClock(0)}`)
})

test('DSH Go adapter is a no-op without its Cordis inject surface', () => {
  assert.equal(installDshGo({}), false)
  assert.equal(installDshGo(null), false)
})

test('DSH Go package manifest contributes only the native reports panel', () => {
  const pkg = JSON.parse(readFileSync(resolve(PLUGIN_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./go'], './go.js')
  assert.equal(pkg.files.includes('go.js'), true)
  assert.equal(pkg.dshGo.v, 1)
  assert.equal(pkg.dshGo.contributes.panels[0].id, 'reports')
  assert.deepEqual(pkg.dshGo.contributes.panels[0].placement, ['session.tab'])
  assert.equal(Object.hasOwn(pkg.dshGo.contributes, 'composer.strip'), false)
})

test(
  'DSH Go test host receives live updates, changes pages and normalizes copy effects',
  { skip: !existsSync(TEST_HOST_PATH) ? 'DSH Go plugin-kit test host is not available in this checkout' : false },
  async () => {
    const { createTestHost } = await import(pathToFileURL(TEST_HOST_PATH).href)
    let clock = NOW
    let heartbeat = {
      active: true,
      phase: 'thinking',
      step: 3,
      startedAt: NOW - 12_000,
      nextReportAt: NOW + 48_000,
    }
    const values = {
      [GO_HEARTBEAT_KEY]: heartbeat,
      [REPORT_LOG_KEY]: snapshotWithReports()[REPORT_LOG_KEY],
    }
    const session = { id: 'session-1' }
    const changed = new Set()
    const projectionReads = []
    const services = {
      sessions: {
        get: (id) => id === session.id ? session : undefined,
        list: () => [session],
      },
      sessionProjections: {
        getProjections: (subject, keys) => {
          assert.equal(subject, session)
          projectionReads.push([...keys])
          const selected = {}
          for (const key of keys) {
            if (Object.hasOwn(values, key)) selected[key] = values[key]
          }
          return { values: selected }
        },
        onChanged: (listener) => {
          changed.add(listener)
          return () => changed.delete(listener)
        },
      },
    }
    const broadcast = (key) => {
      for (const listener of [...changed]) listener(session, key, values[key], 1)
    }
    const host = createTestHost({ dir: PLUGIN_DIR, services, caps: { locale: 'zh-CN' } })
    let panel
    try {
      assert.equal(installDshGo(host.ctx, { now: () => clock, tickMs: 15, minPushGapMs: 0 }), true)
      const registrations = host.registrations()
      assert.equal(registrations.panels.includes('reports'), true)
      assert.deepEqual(registrations.strips, [])
      assert.equal(registrations.dataPanels.includes('reports'), true)
      const rendered = await host.view('reports', { sessionId: session.id })
      assert.equal(rendered.source, 'registered')
      assert.equal(rendered.stats.bytes > 0, true)
      assert.equal(rendered.view.type, 'stack')
      assert.equal(rendered.view.children[0].text.startsWith('任务运行时'), true)

      panel = host.subscribe('reports', { sessionId: session.id })
      assert.deepEqual(panel.errors, [])
      assert.equal(panel.data.live, '正在思考 · 第 3 步 · 已用时 00:12 · 距下次汇报 00:48')
      assert.equal(panel.history.length, 1)
      assert.deepEqual(projectionReads.at(-1), [GO_HEARTBEAT_KEY, REPORT_LOG_KEY])
      assert.deepEqual(copiedRows(panel.data).map((item) => item.action.args.reportId), [
        'report-9', 'report-10', 'report-11', 'report-12', 'report-13', 'report-14',
      ])

      clock += 1000
      await waitFor(() => panel.data.live.includes('已用时 00:13'), 'one timer tick to update the panel')
      assert.equal(panel.data.live, '正在思考 · 第 3 步 · 已用时 00:13 · 距下次汇报 00:47')

      heartbeat = { ...heartbeat, phase: 'tool', step: 4, startedAt: clock - 20_000, nextReportAt: clock + 100_000 }
      values[GO_HEARTBEAT_KEY] = heartbeat
      broadcast(GO_HEARTBEAT_KEY)
      assert.equal(panel.data.live, '正在执行 · 第 4 步 · 已用时 00:20 · 距下次汇报 01:40')

      clock = heartbeat.nextReportAt
      await waitFor(() => panel.data.live.startsWith('正在整理本次汇报'), 'the panel to mark the report due')
      assert.equal(panel.data.live, '正在整理本次汇报… · 第 4 步 · 已用时 02:00')

      const beforeOlder = panel.history.length
      const older = await host.invoke('reports', {
        surface: 'panel',
        action: 'older',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(older.issues, [])
      assert.deepEqual(older.effects, [{ type: 'toast', text: '已显示第 2 页' }])
      assert.equal(panel.history.length, beforeOlder + 1)
      assert.equal(panel.data.overview, '汇报记录 14 条 · 第 2/3 页 · 最新在下方')
      assert.deepEqual(copiedRows(panel.data).map((item) => item.action.args.reportId), [
        'report-3', 'report-4', 'report-5', 'report-6', 'report-7', 'report-8',
      ])
      assert.deepEqual(panel.data.actions.map((action) => action.action), ['newer', 'older', 'latest', 'copy'])

      const pageThree = await host.invoke('reports', {
        surface: 'panel',
        action: 'older',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(pageThree.effects, [{ type: 'toast', text: '已显示第 3 页' }])
      assert.equal(panel.data.overview, '汇报记录 14 条 · 第 3/3 页 · 最新在下方')
      assert.deepEqual(copiedRows(panel.data).map((item) => item.action.args.reportId), ['report-1', 'report-2'])
      assert.deepEqual(panel.data.actions.map((action) => action.action), ['newer', 'latest', 'copy'])
      const beforeOldestToast = panel.history.length
      const oldest = await host.invoke('reports', {
        surface: 'panel',
        action: 'older',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(oldest.effects, [{ type: 'toast', text: '已经是最早的记录' }])
      assert.equal(panel.history.length, beforeOldestToast)

      const newer = await host.invoke('reports', {
        surface: 'panel',
        action: 'newer',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(newer.effects, [{ type: 'toast', text: '已显示第 2 页' }])
      assert.equal(copiedRows(panel.data)[0].action.args.reportId, 'report-3')
      const latest = await host.invoke('reports', {
        surface: 'panel',
        action: 'latest',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(latest.effects, [{ type: 'toast', text: '已显示第 1 页' }])
      assert.equal(copiedRows(panel.data)[0].action.args.reportId, 'report-9')
      const alreadyNewest = await host.invoke('reports', {
        surface: 'panel',
        action: 'latest',
        scope: { sessionId: session.id },
      })
      assert.deepEqual(alreadyNewest.effects, [{ type: 'toast', text: '已经是最新的记录' }])

      const copied = await host.invoke('reports', {
        surface: 'panel',
        action: 'copy',
        scope: { sessionId: session.id },
        value: { reportId: 'report-5' },
        locale: 'en-US',
      })
      assert.deepEqual(copied.issues, [])
      assert.equal(copied.effects.length, 2)
      assert.equal(copied.effects[0].type, 'copy')
      assert.equal(copied.effects[0].text, formatReportCopy(values[REPORT_LOG_KEY].reports[4], 'en-US'))
      assert.equal(copied.effects[0].text.startsWith(`Progress report #5 · Working · ${formatClock(values[REPORT_LOG_KEY].reports[4].at)}`), true)
      assert.deepEqual(copied.effects[1], { type: 'toast', text: 'Copied to clipboard' })

      const latestCopy = await host.invoke('reports', {
        surface: 'panel',
        action: 'copy',
        scope: { sessionId: session.id },
        locale: 'zh-CN',
      })
      assert.equal(latestCopy.effects[0].type, 'copy')
      assert.equal(latestCopy.effects[0].text.startsWith('进度汇报 #14 · 正在思考 · '), true)
      assert.equal(latestCopy.effects[0].text.includes('这一轮的具体进展 14。'), true)
      assert.deepEqual(latestCopy.effects[1], { type: 'toast', text: '已复制到剪贴板' })

      const missing = await host.invoke('reports', {
        surface: 'panel',
        action: 'copy',
        scope: { sessionId: session.id },
        value: { reportId: 'gone' },
        locale: 'zh-CN',
      })
      assert.deepEqual(missing.issues, [])
      assert.deepEqual(missing.effects, [{ type: 'toast', text: '这条汇报已不在当前记录中' }])

      values[GO_HEARTBEAT_KEY] = { ...heartbeat, active: false }
      broadcast(GO_HEARTBEAT_KEY)
      assert.equal(panel.data.live, '当前没有进行中的任务。')

      const missingSession = host.subscribe('reports', { sessionId: 'not-running' })
      assert.deepEqual(missingSession.errors, [])
      assert.equal(missingSession.data.live, '当前没有进行中的任务。')
      assert.equal(missingSession.data.overview, '汇报记录 0 条')
      missingSession.stop()

      const stoppedAt = panel.history.length
      panel.stop()
      clock += 5000
      values[GO_HEARTBEAT_KEY] = { ...heartbeat, step: 99, startedAt: clock - 5000 }
      broadcast(GO_HEARTBEAT_KEY)
      await delay(50)
      assert.equal(panel.history.length, stoppedAt)
      assert.equal(host.violations.length, 0)
    } finally {
      panel?.stop()
      host.dispose()
    }
    assert.equal(changed.size, 0)
  },
)
