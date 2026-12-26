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
  assert.match(text, /进度汇报/)
  assert.match(text, /独立面板 · 不进入对话与模型上下文/)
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
  assert.deepEqual(cards.map((node) => node.props['data-phase']), ['tool', 'thinking', 'thinking'])
  assert.deepEqual(cards.map((node) => node.props['data-interval-ms']), [120_000, 120_000, 60_000])
  // The latest active question comes first. Numbering restarts inside each question.
  assert.deepEqual(cards.map((node) => node.props['data-dsh-progress-number']), [1, 2, 1])
  assert.deepEqual(cards.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-card-title'))), ['进度汇报 #1', '进度汇报 #2', '进度汇报 #1'])
  assert.deepEqual(groups.map((node) => node.props['data-dsh-progress-request']), [2, 1])
  assert.deepEqual(groups.map((node) => node.props['data-current']), ['true', undefined])
  assert.equal(nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-current'] !== undefined).length, 1)
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-label'))), ['第 2 次提问', '第 1 次提问'])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-prompt'))), [
    '继续完成独立面板测试，并保留每个提问下的汇报… 另附 2 个附件', '先检查流式事件，并告诉我第一步如何验证。',
  ])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.['data-dsh-progress-group-count'] !== undefined))), ['1 条', '2 条'])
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
  assert.match(text, /3 条/)
  assert.match(text, /最新在前 · 按提问分组/)
  assert.match(text, /任务进行中·正在执行第 7 步 · 已用时 04:00/)
  assert.match(text, /距下次汇报02:00/)
  const livePrompt = nodesIn(root, []).filter((node) => node.props?.['data-dsh-progress-live-prompt'] !== undefined)
  assert.equal(livePrompt.length, 1)
  assert.equal(textOf(livePrompt[0]), '第 2 次提问当前继续完成独立面板测试，并保留每个提问下的汇报… 另附 2 个附件')
  assert.ok(text.indexOf('第 2 次提问') < text.indexOf('第 1 次提问'))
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
  assert.match(nextText, /Progress reports/)
  assert.match(nextText, /Separate panel · not added to chat or model context/)
  assert.match(nextText, /3 reports/)
  assert.match(nextText, /Newest first · grouped by question/)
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
  assert.deepEqual(groups.map((node) => node.props['data-dsh-progress-request']), ['turn-4', 'turn-2'])
  assert.deepEqual(cards.map((node) => node.props['data-dsh-progress-number']), [2, 1, 1])
  assert.deepEqual(groups.map((node) => textOf(findNode(node, (child) => child.props?.className === 'dsh-ph-request-label'))), ['Earlier history · turn 4', 'Earlier history · turn 2'])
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
