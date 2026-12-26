import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

// Load the real hand-authored browser artifact with a very small hooks driver.
// This verifies the slot contract, localized rendered text and the visible
// countdown without needing a DOM or React as a test dependency.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const BASE = 1_000_000
const RealDate = Date

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'style' || node.type === 'script') return ''
  return textOf(node.props?.children)
}

function nodesIn(node, found = []) {
  if (Array.isArray(node)) {
    for (const child of node) nodesIn(child, found)
  } else if (node && typeof node === 'object') {
    found.push(node)
    nodesIn(node.props?.children, found)
  }
  return found
}

function findNode(root, predicate) {
  return nodesIn(root).find(predicate)
}

function attachRef(ref, value) {
  if (typeof ref === 'function') ref(value)
  else if (ref && typeof ref === 'object') ref.current = value
}

async function createWorld({ locale: initialLocale = 'zh' } = {}) {
  const clock = { now: BASE }
  const timers = new Map()
  let nextTimer = 1
  let currentLocale = initialLocale
  let revision = 0
  let localeDefinitions
  const localeListeners = new Set()
  const effects = []
  const registrations = []
  const instances = []
  let loaded

  const React = {}
  let current
  const h = (type, config, ...children) => {
    const props = { ...(config ?? {}) }
    if (children.length === 1) props.children = children[0]
    else if (children.length > 1) props.children = children
    return { type, props }
  }
  React.createElement = h

  function expand(node) {
    if (Array.isArray(node)) return node.map(expand)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    if (node.props && Object.hasOwn(node.props, 'children')) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } }
    }
    return node
  }

  function schedule(instance) {
    if (!instance.mounted) return
    if (instance.rendering) {
      instance.dirty = true
      return
    }
    render(instance)
  }

  function render(instance) {
    if (!instance.mounted) return
    instance.rendering = true
    try {
      let passes = 0
      do {
        assert.ok(++passes < 40, 'rendering should settle')
        instance.dirty = false
        instance.cursor = 0
        instance.pending = []
        current = instance
        instance.output = expand(instance.component(instance.props))
        current = undefined
        for (const { hook, effect } of instance.pending) {
          if (typeof hook.cleanup === 'function') hook.cleanup()
          const cleanup = effect()
          hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        }
      } while (instance.dirty)
    } finally {
      instance.rendering = false
      current = undefined
    }
  }

  React.useState = (initial) => {
    const instance = current
    const index = instance.cursor++
    let hook = instance.hooks[index]
    if (!hook) {
      hook = { value: typeof initial === 'function' ? initial() : initial }
      instance.hooks[index] = hook
    }
    const setState = (next) => {
      if (!instance.mounted) return
      const value = typeof next === 'function' ? next(hook.value) : next
      if (Object.is(value, hook.value)) return
      hook.value = value
      schedule(instance)
    }
    return [hook.value, setState]
  }

  React.useEffect = (effect, deps) => {
    const instance = current
    const index = instance.cursor++
    const previous = instance.hooks[index]
    const changed = !previous || deps === undefined || !depsEqual(previous.deps, deps)
    if (!previous) instance.hooks[index] = { deps }
    else if (changed) previous.deps = deps
    if (changed) instance.pending.push({ hook: instance.hooks[index], effect })
  }

  React.useRef = (initial) => {
    const instance = current
    const index = instance.cursor++
    let hook = instance.hooks[index]
    if (!hook) {
      hook = { current: typeof initial === 'function' ? initial() : initial }
      instance.hooks[index] = hook
    }
    return hook
  }

  function depsEqual(previous, next) {
    if (previous === undefined || next === undefined) return previous === next
    return previous.length === next.length && previous.every((value, at) => Object.is(value, next[at]))
  }

  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length > 0 ? args : [clock.now]))
    }
    static now() { return clock.now }
  }

  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition } } },
    Date: FakeDate,
    setInterval(callback, milliseconds) {
      const id = nextTimer++
      timers.set(id, { callback, milliseconds })
      return id
    },
    clearInterval(id) { timers.delete(id) },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const client = loaded.factory((name) => {
    assert.equal(name, 'react')
    return React
  })

  const locale = {
    register(namespace, dictionaries) {
      localeDefinitions = { namespace, dictionaries: { ...dictionaries } }
      return () => {}
    },
    bind(namespace) {
      assert.equal(namespace, 'progressHeartbeat')
      return (key, params) => {
        assert.equal(namespace, localeDefinitions.namespace)
        const template = localeDefinitions.dictionaries[currentLocale][key]
        assert.equal(typeof template, 'string', `missing ${currentLocale} message ${key}`)
        return template.replace(/\{(\w+)\}/g, (match, name) =>
          Object.hasOwn(params ?? {}, name) ? String(params[name]) : match)
      }
    },
    subscribe(listener) {
      localeListeners.add(listener)
      return () => localeListeners.delete(listener)
    },
    getSnapshot() { return { revision } },
  }

  const ctx = {
    effect(effect, label) {
      const cleanup = effect()
      assert.equal(typeof cleanup, 'function')
      effects.push({ label, cleanup })
      return cleanup
    },
    locale,
    slots: {
      inject(name, callback) {
        assert.equal(name, 'conversation.view')
        callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale'])
  client.apply(ctx)

  function viewProps({ view, log, running = true }) {
    return {
      useSession(selector) { return selector({ running }) },
      useProjection(key) {
        if (key === 'progressHeartbeat') return view
        assert.equal(key, 'progressHeartbeatLog')
        return log
      },
      t: locale.bind('progressHeartbeat'),
    }
  }

  function mountView(initial) {
    const registration = registrations.find((entry) => entry.options.name === 'conversation.view')
    assert.ok(registration, 'the conversation view is registered')
    const state = { ...initial }
    const instance = {
      component: registration.component, props: viewProps(state), hooks: [], cursor: 0,
      mounted: true, rendering: false, dirty: false, output: undefined,
    }
    instances.push(instance)
    render(instance)
    return {
      output() { return instance.output },
      update(next) {
        Object.assign(state, next)
        instance.props = viewProps(state)
        schedule(instance)
      },
      unmount() {
        if (!instance.mounted) return
        instance.mounted = false
        for (const hook of instance.hooks) {
          if (typeof hook?.cleanup === 'function') hook.cleanup()
        }
        instance.hooks = []
        instance.output = undefined
      },
    }
  }

  return {
    client,
    clock,
    effects,
    registrations,
    intervalCount: () => timers.size,
    mountView,
    t: locale.bind('progressHeartbeat'),
    switchLocale(next) {
      currentLocale = next
      revision += 1
      for (const listener of [...localeListeners]) listener()
      for (const instance of instances) schedule(instance)
    },
    advance(milliseconds, step = 1_000) {
      assert.ok(milliseconds >= 0 && milliseconds % step === 0)
      for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
        clock.now += step
        for (const timer of [...timers.values()]) {
          assert.equal(timer.milliseconds, 1_000)
          timer.callback()
        }
      }
    },
    dispose() {
      for (const entry of effects) entry.cleanup()
    },
  }
}

function viewAt(now = BASE, overrides = {}) {
  return {
    active: true, turn: 4, step: 7, phase: 'thinking', pending: [], tools: 2,
    startedAt: BASE - 10_000, intervalMs: 60_000, nextReportAt: BASE + 60_000,
    reportCount: 0, lastReportedTaskKey: null, ...overrides,
  }
}

function report(overrides = {}) {
  return {
    id: 'ph-1-1-1060000',
    text: '我正在梳理实时进度信息的来源，确认哪些内容适合显示在独立面板里。',
    phase: 'thinking', at: BASE, turn: 4, step: 1, elapsedMs: 60_000,
    index: 1, intervalMs: 60_000, nextReportAt: BASE + 60_000,
    taskKey: '实现进度面板', ...overrides,
  }
}

test('registers exactly one localized conversation-view tab and no old dock or chat hooks', async () => {
  const world = await createWorld({ locale: 'zh' })
  assert.deepEqual(world.effects.map((entry) => entry.label), ['progress-heartbeat: locale'])
  assert.equal(world.registrations.length, 1)
  const tab = world.registrations[0]
  assert.deepEqual({ ...tab.options, label: typeof tab.options.label }, {
    name: 'conversation.view', id: 'progress-heartbeat', order: 10, locale: 'progressHeartbeat', label: 'function',
  })
  assert.equal(tab.options.label(), '进度汇报')
  world.switchLocale('en')
  assert.equal(tab.options.label(), 'Progress')
  assert.equal(tab.component.displayName, 'ProgressReportView')
  world.dispose()
})

test('active empty state counts down every second and stops its clock when idle or unmounted', async () => {
  const world = await createWorld({ locale: 'zh' })
  const mounted = world.mountView({ view: viewAt(), log: { version: 2, reports: [], questions: [] }, running: true })
  let root = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  let text = textOf(root)

  assert.equal(world.intervalCount(), 1)
  assert.doesNotMatch(text, /独立面板|汇报记录|任务运行时，约每分钟|从早到晚/)
  assert.match(text, /任务进行中·正在思考/)
  assert.match(text, /任务进行中·正在思考第 7 步 · 已用时 00:10/)
  assert.doesNotMatch(text, /第 4 轮/)
  assert.match(text, /距下次汇报01:00/)
  assert.match(text, /任务有变化 · 1 分钟节奏/)
  assert.match(text, /第一份汇报正在路上/)
  assert.equal(nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-report'] !== undefined).length, 0)

  world.advance(1_000)
  text = textOf(mounted.output())
  assert.match(text, /第 7 步 · 已用时 00:11/)
  assert.match(text, /距下次汇报00:59/)
  world.advance(46_000)
  text = textOf(mounted.output())
  assert.match(text, /距下次汇报00:13/)
  assert.match(text, /已用时 00:57/)

  mounted.update({ running: false })
  root = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  text = textOf(root)
  assert.equal(world.intervalCount(), 0)
  assert.equal(findNode(root, (node) => node.props?.['data-dsh-progress-live'] !== undefined), undefined)
  assert.match(text, /还没有进度汇报/)
  assert.match(text, /开始一个需要持续推进的任务后/)
  assert.doesNotMatch(text, /距下次汇报/)

  mounted.update({ running: true })
  assert.equal(world.intervalCount(), 1)
  assert.match(textOf(mounted.output()), /距下次汇报00:13/)
  world.advance(8_000)
  assert.match(textOf(mounted.output()), /距下次汇报00:05/)

  mounted.unmount()
  assert.equal(world.intervalCount(), 0)
  world.dispose()
})

test('groups stored reports under the real user question with local numbering, prompt previews and a current marker', async () => {
  const world = await createWorld({ locale: 'zh' })
  const reports = [
    report({ id: 'ph-4-1-1060000', at: BASE - 240_000, nextReportAt: BASE - 180_000, elapsedMs: 60_000, requestId: 1, text: '我正在检查流式事件里是否包含可以直接使用的思考内容。' }),
    report({ id: 'ph-4-2-1060000', at: BASE - 180_000, nextReportAt: BASE - 60_000, elapsedMs: 120_000, index: 2, step: 5, intervalMs: 120_000, requestId: 1, text: '我正在确认工具执行与思考切换时，进度面板能否保留正确的阶段。' }),
    report({
      id: 'ph-4-3-1070000', at: BASE - 120_000, nextReportAt: BASE + 120_000, elapsedMs: 180_000, index: 3, step: 7,
      phase: 'tool', intervalMs: 120_000, requestId: 2, taskKey: '验证独立面板', text: '我正在运行界面回归测试，检查独立面板在任务未变化时是否按两分钟节奏汇报。',
    }),
  ]
  const questions = [
    { id: 1, text: '先检查流式事件，并告诉我第一步如何验证。', attachments: 0, truncated: false },
    { id: 2, text: '继续完成独立面板测试，并保留每个提问下的汇报', attachments: 2, truncated: true },
  ]
  const mounted = world.mountView({
    view: viewAt(BASE, { startedAt: BASE - 240_000, nextReportAt: BASE + 120_000, intervalMs: 120_000, phase: 'tool', reportCount: 3, lastReportedTaskKey: '验证独立面板' }),
    log: { version: 2, reports, questions },
    running: true,
  })
  const root = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  const text = textOf(root)
  const cards = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-report'] !== undefined)
  const groups = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-group'] !== undefined)

  assert.equal(cards.length, 3)
  assert.deepEqual(cards.map((node) => node.props['data-phase']), ['thinking', 'thinking', 'tool'])
  assert.deepEqual(cards.map((node) => node.props['data-interval-ms']), [60_000, 120_000, 120_000])
  // Questions and reports both read top-to-bottom, oldest to newest. Numbering
  // restarts inside each question, so the newest report is the final card.
  assert.deepEqual(cards.map((node) => node.props['data-dsh-progress-number']), [1, 2, 1])
  assert.deepEqual(cards.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-card-title'))), ['进度汇报 #1', '进度汇报 #2', '进度汇报 #1'])
  assert.deepEqual(groups.map((node) => node.props['data-dsh-progress-request']), [1, 2])
  assert.deepEqual(groups.map((node) => node.props['data-current']), [undefined, 'true'])
  assert.equal(nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-current'] !== undefined).length, 1)
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-label'))), ['第 1 次提问', '第 2 次提问'])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-prompt'))), [
    '先检查流式事件，并告诉我第一步如何验证。', '继续完成独立面板测试，并保留每个提问下的汇报… 另附 2 个附件',
  ])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.['data-dsh-progress-group-count'] !== undefined))), ['2 条', '1 条'])
  assert.equal(nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-log'] !== undefined)[0].props['data-count'], 3)
  assert.match(text, /正在运行界面回归测试/)
  assert.match(text, /正在确认工具执行与思考切换时/)
  assert.match(text, /正在检查流式事件里是否包含/)
  assert.match(text, /进度汇报 #1正在执行第 7 步/)
  assert.match(text, /进度汇报 #2正在思考第 5 步/)
  assert.match(text, /进度汇报 #1正在思考第 1 步/)
  assert.doesNotMatch(text, /第 4 轮/)
  assert.match(text, /已用时 03:00/)
  assert.match(text, /已用时 02:00/)
  assert.match(text, /已用时 01:00/)
  assert.match(text, /任务未变，约 2 分钟后再汇报/)
  assert.match(text, /任务变化后约 1 分钟再汇报/)
  assert.equal(findNode(root, (node) => node.props?.['data-dsh-progress-summary'] !== undefined), undefined)
  assert.doesNotMatch(text, /从早到晚 · 最新汇报在最下方/)
  assert.match(text, /任务进行中·正在执行第 7 步 · 已用时 04:00/)
  assert.match(text, /距下次汇报02:00/)
  const livePrompt = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-live-prompt'] !== undefined)
  assert.equal(livePrompt.length, 1)
  assert.equal(textOf(livePrompt[0]), '第 2 次提问当前继续完成独立面板测试，并保留每个提问下的汇报… 另附 2 个附件')
  const history = findNode(root, (node) => node.props?.['data-dsh-progress-log'] !== undefined)
  const historyText = textOf(history)
  const firstReportAt = historyText.indexOf('我正在检查流式事件')
  const secondReportAt = historyText.indexOf('我正在确认工具执行与思考切换时')
  const newestReportAt = historyText.indexOf('我正在运行界面回归测试')
  assert.ok(firstReportAt >= 0 && firstReportAt < secondReportAt && secondReportAt < newestReportAt)
  assert.ok(historyText.indexOf('第 1 次提问') < historyText.indexOf('第 2 次提问'))
  assert.doesNotMatch(text, /第一份汇报正在路上/)
  assert.equal(nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-countdown'] !== undefined)[0].props.className.includes('dsh-ph-soon'), false)

  mounted.update({ view: viewAt(BASE, { startedAt: BASE - 240_000, nextReportAt: BASE + 120_000, intervalMs: 120_000, phase: 'tool', reportCount: 3, lastReportedTaskKey: '验证独立面板' }) })
  let nextText = textOf(mounted.output())
  assert.match(nextText, /任务未变 · 2 分钟节奏/)
  // A finished task keeps its durable history but hides the live question and current tag.
  mounted.update({ running: false })
  nextText = textOf(mounted.output())
  assert.doesNotMatch(nextText, /第 2 次提问当前/)
  assert.equal(nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-current'] !== undefined).length, 0)
  assert.equal(nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-live-prompt'] !== undefined).length, 0)
  assert.doesNotMatch(nextText, /距下次汇报/)

  world.switchLocale('en')
  nextText = textOf(mounted.output())
  assert.doesNotMatch(nextText, /Progress reports|Separate panel|Oldest first|3 reports/)
  assert.match(nextText, /Question 2/)
  assert.match(nextText, /Question 1/)
  assert.match(nextText, /plus 2 attachments/)
  mounted.unmount()
  world.dispose()
})

test('falls back safely for legacy reports and handles attachment-only questions and the English live prompt', async () => {
  const world = await createWorld({ locale: 'en' })
  const mounted = world.mountView({
    view: viewAt(BASE, { reportCount: 3, lastReportedTaskKey: 'x' }),
    log: {
      version: 2,
      reports: [
        report({ id: 'legacy-4-1', at: BASE - 240_000, requestId: null, turn: 4, text: 'Legacy turn four progress.' }),
        report({ id: 'legacy-4-2', at: BASE - 180_000, requestId: null, turn: 4, text: 'Second legacy turn four progress.' }),
        report({ id: 'legacy-2-1', at: BASE - 300_000, requestId: null, turn: 2, text: 'Legacy turn two progress.' }),
      ],
      questions: [{ id: 9, text: '', attachments: 2, truncated: false }],
    },
    running: true,
  })
  const root = mounted.output()
  const text = textOf(root)
  const groups = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-group'] !== undefined)
  const cards = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-report'] !== undefined)
  assert.deepEqual(groups.map((node) => node.props['data-dsh-progress-request']), ['turn-2', 'turn-4'])
  assert.deepEqual(cards.map((node) => node.props['data-dsh-progress-number']), [1, 1, 2])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-label'))), ['Earlier history · turn 2', 'Earlier history · turn 4'])
  assert.match(text, /Older records did not keep the original question/)
  assert.equal(groups.some((node) => node.props['data-current'] === 'true'), false)
  const livePrompt = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-live-prompt'] !== undefined)
  assert.equal(livePrompt.length, 1)
  assert.equal(textOf(livePrompt[0]), 'Question 9CurrentSent 2 attachments only')
  // An empty question without attachments can never reach the UI as a real group label.
  mounted.update({ log: { version: 2, reports: [], questions: [{ id: 9, text: '', attachments: 0, truncated: false }] }, view: viewAt(BASE) })
  assert.match(textOf(mounted.output()), /The first report is on its way/)
  assert.doesNotMatch(textOf(mounted.output()), /Question 9/)
  mounted.unmount()
  world.dispose()
})

test('report jump rail marks chronological question groups, previews their first report, and jumps there', async () => {
  const world = await createWorld({ locale: 'zh' })
  const reports = [
    report({ id: 'ph-4-1-1060000', at: BASE - 240_000, requestId: 1, text: '已完成的思考内容。' }),
    report({ id: 'ph-4-2-1060000', at: BASE - 180_000, index: 2, step: 5, requestId: 1, phase: 'answering', text: '第二份汇报。' }),
    report({ id: 'ph-4-3-1070000', at: BASE - 120_000, index: 3, step: 7, requestId: 2, phase: 'tool', text: '最新一份工具执行汇报。' }),
  ]
  const questions = [
    { id: 1, text: '第一个问题', attachments: 0, truncated: false },
    { id: 2, text: '第二个问题', attachments: 0, truncated: false },
  ]
  const mounted = world.mountView({
    view: viewAt(),
    log: { version: 2, reports, questions },
    running: true,
  })
  const root = mounted.output()
  const rail = findNode(root, (node) => node.props?.['data-dsh-progress-rail'] !== undefined)
  assert.ok(rail)
  assert.equal(rail.type, 'nav')
  assert.equal(rail.props['aria-label'], '汇报跳转栏')
  let jumps = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  // One button per question, in the same top-to-bottom order as the groups.
  assert.deepEqual(jumps.map((node) => node.props['data-dsh-progress-jump']), [
    'question:1',
    'question:2',
  ])
  assert.deepEqual(jumps.map((node) => node.props['aria-label']), [
    '跳转到第 1 次提问的第一条进度汇报，正在思考',
    '跳转到第 2 次提问的第一条进度汇报，正在执行',
  ])
  assert.deepEqual(jumps.map((node) => node.props['data-dsh-progress-jump-active']), ['true', undefined])
  assert.deepEqual(jumps.map((node) => node.props['data-preview']), [undefined, undefined])
  assert.equal(findNode(root, (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined), undefined)

  // Hovering the first question previews its first report, not the newer one in
  // the same group. The second question's first (and only) report is also #1.
  jumps[0].props.onPointerEnter()
  let preview = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined)
  assert.ok(preview)
  assert.equal(preview.props['data-dsh-progress-rail-preview-for'], 'question:1')
  assert.match(textOf(preview), /第 1 次提问 · 进度汇报 #1/)
  assert.match(textOf(preview), /正在思考/)
  assert.match(textOf(preview), /已完成的思考内容。/)
  assert.doesNotMatch(textOf(preview), /第二份汇报。/)

  jumps[1].props.onPointerEnter()
  preview = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined)
  assert.ok(preview)
  assert.equal(preview.props['data-dsh-progress-rail-preview-for'], 'question:2')
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  assert.equal(jumps[1].props['data-preview'], 'true')
  assert.equal(jumps[1].props['aria-describedby'], 'dsh-ph-rail-preview')
  assert.match(textOf(preview), /第 2 次提问 · 进度汇报 #1/)
  assert.match(textOf(preview), /正在执行/)
  assert.match(textOf(preview), /最新一份工具执行汇报。/)

  jumps[1].props.onBlur()
  assert.equal(findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined), undefined)
  jumps[1].props.onFocus()
  assert.ok(findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined))
  jumps[1].props.onClick()
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  assert.deepEqual(jumps.map((node) => node.props['data-dsh-progress-jump-active']), [undefined, 'true'])
  assert.ok(findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined))
  findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail'] !== undefined).props.onPointerLeave()
  assert.equal(findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail-preview'] !== undefined), undefined)

  // Give the viewport and cards geometry for the first question. Clicking its
  // mark must scroll to report #1 — never to the newer #2 card below it.
  const scrollCalls = []
  const reads = []
  let currentRoot = mounted.output()
  const scrollerNode = findNode(currentRoot, (node) => node.props?.['data-dsh-progress-scroll'] !== undefined)
  const currentCards = nodesIn(currentRoot, []).filter((node) => node.props?.['data-dsh-progress-report'] !== undefined)
  const fakeScroller = {
    scrollTop: 300,
    clientHeight: 520,
    scrollHeight: 5000,
    getBoundingClientRect() { return { top: 100, bottom: 620 } },
    scrollTo(options) { scrollCalls.push(options); this.scrollTop = options.top },
  }
  attachRef(scrollerNode.props.ref, fakeScroller)
  attachRef(currentCards[0].props.ref, { getBoundingClientRect() { reads.push('question-1-first'); return { top: 360, bottom: 410 } } })
  attachRef(currentCards[1].props.ref, { getBoundingClientRect() { reads.push('question-1-second'); return { top: 590, bottom: 650 } } })
  attachRef(currentCards[2].props.ref, { getBoundingClientRect() { reads.push('question-2-first'); return { top: 830, bottom: 900 } } })
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  jumps[0].props.onClick()
  assert.deepEqual(reads, ['question-1-first'])
  assert.deepEqual(scrollCalls.map((call) => ({ ...call })), [{ top: 542, behavior: 'smooth' }])
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  assert.deepEqual(jumps.map((node) => node.props['data-dsh-progress-jump-active']), ['true', undefined])

  // A hot reload may reuse the old root element, which used to own the
  // scroll position. It must never offset the new inner scroller or the rail.
  const view = findNode(root, (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  const scroller = findNode(root, (node) => node.props?.['data-dsh-progress-scroll'] !== undefined)
  assert.ok(view && scroller)
  assert.notEqual(view, scroller)
  assert.equal(view.props.onScroll, undefined)
  // Opting into ConversationRoot's composer-overlay layout keeps this view
  // at the conversation viewport height with its own scroller. Without it
  // DSH grows the view to its full content and scrolls the whole tab.
  assert.equal(view.props['data-conversation-composer-overlay'], '')
  const stylesheet = findNode(root, (node) => node.type === 'style').props.children
  assert.match(stylesheet, /\.dsh-ph-view\s*\{[^}]*isolation:\s*isolate;[^}]*display:\s*flex;[^}]*min-height:\s*0;/)
  assert.match(stylesheet, /\.dsh-ph-scroll\s*\{[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;[^}]*var\(--dsh-composer-height, 152px\)/)
  const staleRoot = { scrollTop: 2740 }
  view.props.ref(staleRoot)
  assert.equal(staleRoot.scrollTop, 0)
  const freshRoot = { scrollTop: 0 }
  view.props.ref(freshRoot)
  assert.equal(freshRoot.scrollTop, 0)

  world.switchLocale('en')
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  assert.deepEqual(jumps.map((node) => node.props['aria-label']), [
    'Jump to the first progress report for Question 1, Thinking',
    'Jump to the first progress report for Question 2, Working',
  ])

  // Marks represent questions, not reports: one question with several reports
  // needs no rail, while two questions with one report each still get both marks.
  mounted.update({ log: { version: 2, reports: reports.slice(0, 2), questions } })
  const railAfter = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail'] !== undefined)
  assert.equal(railAfter, undefined, 'a single question group needs no jump rail, even with multiple reports')
  mounted.update({ log: { version: 2, reports: [reports[0], reports[2]], questions } })
  const railAgain = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-rail'] !== undefined)
  assert.ok(railAgain, 'two question groups each with one report still get the rail')
  jumps = nodesIn(mounted.output(), []).filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  assert.deepEqual(jumps.map((node) => node.props['data-dsh-progress-jump']), ['question:1', 'question:2'])
  mounted.unmount()
  world.dispose()
})

test('reports open at the newest bottom and follow appends only while the reader stays at the bottom', async () => {
  const world = await createWorld({ locale: 'zh' })
  const first = report({
    id: 'ph-q1-1', at: BASE - 240_000, index: 1, requestId: 1, text: '第一组第一条。',
  })
  const second = report({
    id: 'ph-q1-2', at: BASE - 180_000, index: 2, step: 3, requestId: 1, text: '第一组第二条。',
  })
  const third = report({
    id: 'ph-q2-1', at: BASE - 120_000, index: 3, step: 7, requestId: 2, phase: 'tool', text: '第二组第一条。',
  })
  const fourth = report({
    id: 'ph-q2-2', at: BASE - 60_000, index: 4, step: 8, requestId: 2, phase: 'tool', text: '第二组第二条。',
  })
  const fifth = report({
    id: 'ph-q2-3', at: BASE - 30_000, index: 5, step: 9, requestId: 2, phase: 'tool', text: '第二组第三条。',
  })
  const sixth = report({
    id: 'ph-q2-4', at: BASE - 10_000, index: 6, step: 10, requestId: 2, phase: 'tool', text: '第二组第四条。',
  })
  const questions = [
    { id: 1, text: '第一个问题', attachments: 0, truncated: false },
    { id: 2, text: '第二个问题', attachments: 0, truncated: false },
  ]
  const mounted = world.mountView({
    view: viewAt(),
    log: { version: 2, reports: [first, second, third], questions },
    running: true,
  })
  const reportCards = () => nodesIn(mounted.output(), [])
    .filter((node) => node.props?.['data-dsh-progress-anchor'] !== undefined)
  assert.deepEqual(reportCards().map((node) => node.props['data-dsh-progress-anchor']), [
    'question:1:ph-q1-1', 'question:1:ph-q1-2', 'question:2:ph-q2-1',
  ], 'cards render oldest-first and report #1 is the first card of each question')

  // The fake React driver has no DOM layout, so attach a measured viewport and
  // the card rectangles explicitly. Document positions are fixed; the viewport
  // positions move as scrollTop changes.
  const scroller = {
    scrollTop: 0,
    clientHeight: 500,
    scrollHeight: 2000,
    getBoundingClientRect() { return { top: 100, bottom: 600 } },
  }
  const documentTop = {
    'question:1:ph-q1-1': 20,
    'question:1:ph-q1-2': 300,
    'question:2:ph-q2-1': 650,
    'question:2:ph-q2-2': 960,
  }
  const attachViewport = (root) => attachRef(
    findNode(root, (node) => node.props?.['data-dsh-progress-scroll'] !== undefined).props.ref,
    scroller,
  )
  const attachCards = (root) => {
    for (const node of reportCards()) {
      const key = node.props['data-dsh-progress-anchor']
      if (!Object.hasOwn(documentTop, key)) continue
      attachRef(node.props.ref, {
        getBoundingClientRect() {
          const top = 100 + documentTop[key] - scroller.scrollTop
          return { top, bottom: top + 160 }
        },
      })
    }
  }
  const jumps = () => nodesIn(mounted.output(), [])
    .filter((node) => node.props?.['data-dsh-progress-jump'] !== undefined)
  const activeKeys = () => jumps()
    .filter((node) => node.props['aria-current'] === 'true')
    .map((node) => node.props['data-dsh-progress-jump'])
  const scroll = (scrollTop) => {
    scroller.scrollTop = scrollTop
    findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-scroll'] !== undefined).props.onScroll()
  }

  attachViewport(mounted.output())
  attachCards(mounted.output())
  // Appending a report in the same question changes the signature and runs the
  // layout effect with real measurements. A fresh view starts at the newest end.
  mounted.update({ view: viewAt(), log: { version: 2, reports: [first, second, third, fourth], questions }, running: true })
  assert.equal(scroller.scrollTop, 2000, 'first measured layout aligns the scroll container with its bottom')
  assert.deepEqual(activeKeys(), ['question:2'], 'the newest question is highlighted when opening at the bottom')

  // Scroll up into the first question: the reader now owns the position, and
  // its first report (not the bottom-most report) is the active destination.
  scroll(200)
  assert.deepEqual(activeKeys(), ['question:1'])
  scroller.scrollHeight = 2300
  mounted.update({ view: viewAt(), log: { version: 2, reports: [first, second, third, fourth, fifth], questions }, running: true })
  assert.equal(scroller.scrollTop, 200, 'an appended report must not pull the viewport away while reading old history')
  assert.deepEqual(activeKeys(), ['question:1'])

  // Return to the bottom: the rail reflects the newest question again. From
  // here, another appended report follows the bottom automatically.
  scroll(1800)
  assert.deepEqual(activeKeys(), ['question:2'])
  scroller.scrollHeight = 2600
  mounted.update({ view: viewAt(), log: { version: 2, reports: [first, second, third, fourth, fifth, sixth], questions }, running: true })
  assert.equal(scroller.scrollTop, 2600, 'following resumes when the reader returns to the bottom')
  assert.deepEqual(activeKeys(), ['question:2'])

  mounted.unmount()
  world.dispose()
})

test('shows only the report scrollport and jump rail, without the removed introduction or report summary', async () => {
  const world = await createWorld({ locale: 'zh' })
  const first = report({
    id: 'ph-q1-1', at: BASE - 180_000, index: 1, requestId: 1, text: '第一组第一条。',
  })
  const second = report({
    id: 'ph-q2-1', at: BASE - 60_000, index: 2, step: 2, requestId: 2, phase: 'tool', text: '第二组第一条。',
  })
  const questions = [
    { id: 1, text: '第一个问题', attachments: 0, truncated: false },
    { id: 2, text: '第二个问题', attachments: 0, truncated: false },
  ]
  const mounted = world.mountView({
    view: viewAt(),
    log: { version: 2, reports: [first, second], questions },
    running: true,
  })
  const root = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  const body = findNode(root, (node) => node.props?.['data-dsh-progress-body'] !== undefined)
  const scroller = findNode(root, (node) => node.props?.['data-dsh-progress-scroll'] !== undefined)
  const rail = findNode(root, (node) => node.props?.['data-dsh-progress-rail'] !== undefined)

  assert.ok(body && scroller && rail)
  const styleNode = findNode(root, (node) => node.props?.['data-dsh-progress-heartbeat-style'] !== undefined)
  assert.deepEqual(root.props.children, [styleNode, body],
    'the report body is the only child after the stylesheet, with no introduction above it')
  assert.deepEqual(body.props.children, [scroller, rail],
    'the rail remains centered on the report body')
  for (const attribute of ['chrome', 'summary', 'privacy', 'count']) {
    assert.equal(findNode(root, (node) => node.props?.[`data-dsh-progress-${attribute}`] !== undefined), undefined,
      `the removed report header must not render data-dsh-progress-${attribute}`)
  }
  assert.equal(findNode(root, (node) => node.props?.id === 'dsh-ph-title' || node.props?.className === 'dsh-ph-head'), undefined)
  const log = findNode(scroller, (node) => node.props?.className === 'dsh-ph-log')
  assert.ok(findNode(scroller, (node) => node.props?.['data-dsh-progress-log'] !== undefined),
    'only the report groups belong to the scrolling area')
  assert.equal(log.props['aria-label'], '进度汇报')

  const text = textOf(root)
  assert.doesNotMatch(text, /独立面板|汇报记录|任务运行时，约每分钟整理|从早到晚 · 最新汇报在最下方/)

  const stylesheet = findNode(root, (node) => node.type === 'style').props.children
  assert.doesNotMatch(stylesheet, /\.dsh-ph-(?:chrome|head|mark|title|intro|privacy|section-head|section-title|report-count|order)\b/)
  assert.match(stylesheet, /\.dsh-ph-body\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;/)
  assert.match(stylesheet, /\.dsh-ph-body\s*\{[^}]*position:\s*relative;/)
  assert.match(stylesheet, /\.dsh-ph-scroll\s*\{[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/)

  mounted.unmount()
  world.dispose()
})

test('shows a loading state, falls back to an idle empty state, and degrades to soon at zero', async () => {
  const world = await createWorld({ locale: 'en' })
  const mounted = world.mountView({ view: viewAt(), log: undefined, running: true })
  let root = findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-view'] !== undefined)
  let text = textOf(root)
  assert.match(text, /Loading reports…/)
  assert.equal(findNode(root, (node) => node.props?.['data-dsh-progress-empty'] !== undefined), undefined)

  mounted.update({ log: { version: 1, reports: [] }, running: false })
  text = textOf(mounted.output())
  assert.match(text, /No progress reports yet/)
  assert.match(text, /Start a task that keeps running/)
  assert.equal(world.intervalCount(), 0)

  mounted.update({ view: viewAt(BASE, { nextReportAt: BASE - 1, startedAt: BASE }), running: true })
  text = textOf(mounted.output())
  assert.match(text, /Writing this report…/)
  assert.match(text, /Task in progress/)
  assert.match(text, /Thinking/)
  assert.equal(findNode(mounted.output(), (node) => node.props?.['data-dsh-progress-countdown'] !== undefined).props.className.includes('dsh-ph-soon'), true)
  mounted.unmount()
  world.dispose()
})
