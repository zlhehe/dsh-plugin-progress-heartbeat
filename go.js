/**
 * Native DSH Go surface for Progress heartbeat.
 *
 * DSH Go renders declarative views and asks the host for their data. This
 * adapter only projects the two existing session projections, so it does not
 * trigger reports, call a model, or keep a second history.
 */
import { REPORT_LOG_KEY } from './lib.js'

export const GO_HEARTBEAT_KEY = 'progressHeartbeat'
export const GO_PANEL_ID = 'reports'
export const GO_PAGE_SIZE = 6
const GO_MIN_PUSH_GAP_MS = 250

const ZH = Object.freeze({
  intro: '任务运行时，约每分钟整理一次当前思考或操作；任务没有变化时，间隔自动放缓到 2 分钟。',
  privacy: '独立面板 · 不进主对话与模型上下文',
  phases: Object.freeze({
    starting: '准备开始',
    thinking: '正在思考',
    answering: '正在撰写',
    tool: '正在执行',
    reviewing: '正在整理',
  }),
  idle: '当前没有进行中的任务。',
  organizing: '正在整理本次汇报…',
  elapsed: (time) => `已用时 ${time}`,
  step: (step) => `第 ${step} 步`,
  countdown: (time) => `距下次汇报 ${time}`,
  reportCount: (count) => `汇报记录 ${count} 条`,
  pageStatus: (page, pages) => `第 ${page}/${pages} 页 · 最新在下方`,
  reportTitle: (index, phase) => `进度汇报 #${index} · ${phase}`,
  copyHeading: (index, phase) => `进度汇报 #${index} · ${phase}`,
  question: (id) => `第 ${id} 次提问`,
  current: ' · 当前',
  earlier: (turn) => `较早的汇报 · 第 ${turn} 轮`,
  attachments: (count) => `附件 ${count} 个`,
  emptyTitle: '还没有进度汇报',
  emptyBody: '任务开始运行后，第一条进度会显示在这里。',
  copyWord: '复制',
  older: '更早的记录',
  newer: '较新的记录',
  latest: '回到最新',
  copyLatest: '复制最新汇报',
  copied: '已复制到剪贴板',
  noCopy: '还没有可复制的进度汇报',
  noReports: '还没有可浏览的进度汇报',
  reportMissing: '这条汇报已不在当前记录中',
  atOldest: '已经是最早的记录',
  atNewest: '已经是最新的记录',
  pageChanged: (page) => `已显示第 ${page} 页`,
})

const EN = Object.freeze({
  intro: 'While a task runs, a short note summarizes what is happening about once a minute. If the task stays the same, the interval slows to two minutes.',
  privacy: 'Separate panel · not added to the chat or model context',
  phases: Object.freeze({
    starting: 'Getting started',
    thinking: 'Thinking',
    answering: 'Writing',
    tool: 'Working',
    reviewing: 'Reviewing',
  }),
  idle: 'No task is running.',
  organizing: 'Preparing this report…',
  elapsed: (time) => `Elapsed ${time}`,
  step: (step) => `Step ${step}`,
  countdown: (time) => `Next report in ${time}`,
  reportCount: (count) => `Reports: ${count}`,
  pageStatus: (page, pages) => `Page ${page} of ${pages} · newest at the bottom`,
  reportTitle: (index, phase) => `Progress report #${index} · ${phase}`,
  copyHeading: (index, phase) => `Progress report #${index} · ${phase}`,
  question: (id) => `Question ${id}`,
  current: ' · current',
  earlier: (turn) => `Earlier reports · turn ${turn}`,
  attachments: (count) => `Attachments: ${count}`,
  emptyTitle: 'No progress reports yet',
  emptyBody: 'The first progress note will appear here once a task is running.',
  copyWord: 'Copy',
  older: 'Older reports',
  newer: 'Newer reports',
  latest: 'Back to newest',
  copyLatest: 'Copy latest report',
  copied: 'Copied to clipboard',
  noCopy: 'There is no progress report to copy yet',
  noReports: 'There are no progress reports to browse yet',
  reportMissing: 'That report is no longer available',
  atOldest: 'This is the oldest page',
  atNewest: 'This is the newest page',
  pageChanged: (page) => `Showing page ${page}`,
})

export function words(locale) {
  return /^en(?:[-_]|$)/i.test(String(locale ?? '')) ? EN : ZH
}

export function clipChars(value, limit) {
  return Array.from(String(value)).slice(0, limit).join('')
}

export function formatElapsed(value) {
  const milliseconds = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0
  const total = Math.floor(milliseconds / 1000)
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  const padded = (number) => String(number).padStart(2, '0')
  return hours > 0
    ? `${hours}:${padded(minutes)}:${padded(seconds)}`
    : `${padded(minutes)}:${padded(seconds)}`
}

export function formatCountdown(milliseconds) {
  const seconds = Math.max(0, Math.ceil(Number(milliseconds) / 1000))
  return formatElapsed(seconds * 1000)
}

export function formatClock(at) {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function phaseLabel(w, phase) {
  return w.phases[phase] ?? w.phases.thinking
}

function reportMetadata(report, w) {
  const parts = [w.elapsed(formatElapsed(report.elapsedMs))]
  if (Number.isInteger(report.step) && report.step > 0) parts.push(w.step(report.step))
  return parts
}

export function liveHeartbeatText(heartbeat, now, locale) {
  const w = words(locale)
  const state = heartbeat
  if (!state || state.active !== true) return w.idle
  const elapsed = formatElapsed(Math.max(0, Number(now) - Number(state.startedAt)))
  const overdue = Number.isFinite(state.nextReportAt) && now >= state.nextReportAt
  let text = overdue ? w.organizing : phaseLabel(w, state.phase)
  if (Number.isInteger(state.step) && state.step > 0) text += ` · ${w.step(state.step)}`
  text += ` · ${w.elapsed(elapsed)}`
  if (!overdue && Number.isFinite(state.nextReportAt)) {
    text += ` · ${w.countdown(formatCountdown(state.nextReportAt - now))}`
  }
  return text
}

export function buildPanelView(locale = 'zh') {
  const w = words(locale)
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', text: w.intro, tone: 'muted' },
      { type: 'callout', text: { $: 'data.live' }, tone: 'info' },
      { type: 'text', text: { $: 'data.overview' }, tone: 'muted' },
      { type: 'timeline', items: { $: 'data.reports' } },
      { type: 'actions', items: { $: 'data.actions' } },
      { type: 'text', text: w.privacy, tone: 'muted' },
    ],
  }
}

export function normalizePage(pageIndex, totalReports) {
  const pages = Math.max(1, Math.ceil(totalReports / GO_PAGE_SIZE))
  const index = Number.isFinite(Number(pageIndex)) ? Math.trunc(Number(pageIndex)) : 0
  return { page: Math.min(Math.max(0, index), pages - 1), pages }
}

function questionPreview(question, w) {
  const parts = []
  let text = question.text || ''
  if (question.truncated && text) text += '…'
  if (text) parts.push(text)
  if (question.attachments > 0) parts.push(w.attachments(question.attachments))
  return parts.join(' ')
}

function pageActions(w, page, pages, hasReports) {
  const actions = []
  if (page > 0) actions.push({ label: w.newer, action: 'newer', icon: 'refresh' })
  if (page < pages - 1) actions.push({ label: w.older, action: 'older', icon: 'history' })
  if (page > 0) actions.push({ label: w.latest, action: 'latest', icon: 'check' })
  if (hasReports) actions.push({ label: w.copyLatest, action: 'copy', icon: 'copy' })
  return actions
}

export function buildProgressGoData(snapshot, now, locale = 'zh', requestedPage = 0) {
  const w = words(locale)
  const heartbeat = snapshot?.[GO_HEARTBEAT_KEY] ?? null
  const log = snapshot?.[REPORT_LOG_KEY] ?? null
  const reports = Array.isArray(log?.reports) ? log.reports : []
  const questions = Array.isArray(log?.questions) ? log.questions : []
  const total = reports.length
  const { page, pages } = normalizePage(requestedPage, total)
  const questionsById = new Map(questions.map((question) => [question.id, question]))
  const currentQuestionId = questions.at(-1)?.id ?? null

  const overview = total === 0
    ? w.reportCount(0)
    : `${w.reportCount(total)} · ${w.pageStatus(page + 1, pages)}`
  const timeline = []
  if (total === 0) {
    timeline.push({
      label: w.emptyTitle,
      children: [{ type: 'text', text: w.emptyBody, tone: 'muted' }],
    })
  } else {
    const start = Math.max(0, total - GO_PAGE_SIZE * (page + 1))
    const end = total - GO_PAGE_SIZE * page
    let previousGroup = null
    for (let position = start; position < end; position += 1) {
      const report = reports[position]
      const question = report.requestId === null ? undefined : questionsById.get(report.requestId)
      const group = question ? `q:${question.id}` : `t:${report.turn}`
      const groupTitle = question
        ? w.question(question.id) + (question.id === currentQuestionId ? w.current : '')
        : w.earlier(report.turn)
      const title = w.reportTitle(report.index, phaseLabel(w, report.phase))
      const meta = reportMetadata(report, w).join(' · ')
      const clock = formatClock(report.at)
      const children = []
      if (group !== previousGroup) {
        const subtitle = question ? questionPreview(question, w) : ''
        if (subtitle) children.push({ type: 'text', text: clipChars(subtitle, 2000), tone: 'muted' })
        previousGroup = group
      }
      children.push({ type: 'text', text: clipChars(report.text, 2000) })
      children.push({ type: 'text', text: clipChars([clock, meta].filter(Boolean).join(' · '), 2000), tone: 'muted' })
      children.push({
        type: 'actions',
        items: [{
          label: w.copyWord,
          action: { id: 'copy', args: { reportId: report.id } },
          icon: 'copy',
          style: 'plain',
        }],
      })
      timeline.push({ label: clipChars(`${groupTitle} · ${title}`, 200), children })
    }
  }

  return {
    live: liveHeartbeatText(heartbeat, now, locale),
    overview,
    reports: timeline,
    actions: pageActions(w, page, pages, total > 0),
  }
}

export function formatReportCopy(report, locale = 'zh') {
  const w = words(locale)
  const heading = w.copyHeading(report.index, phaseLabel(w, report.phase))
  const clock = formatClock(report.at)
  const lines = [clock ? `${heading} · ${clock}` : heading, report.text]
  const meta = reportMetadata(report, w).join(' · ')
  if (meta) lines.push(meta)
  return lines.join('\n')
}

export function installDshGo(ctx, options = {}) {
  if (typeof ctx?.inject !== 'function') return false
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const tickMs = Number.isFinite(options.tickMs) && options.tickMs > 0 ? options.tickMs : 1000
  const minGap = Number.isFinite(options.minPushGapMs) && options.minPushGapMs >= 0
    ? options.minPushGapMs
    : GO_MIN_PUSH_GAP_MS

  ctx.inject(['dshGo'], (goCtx) => {
    const dshGo = goCtx.dshGo
    if (!dshGo) return
    const listeners = new Set()
    const pageBySession = new Map()
    let ticker = null
    let offChanged = () => {}
    let closed = false

    const service = (name) => {
      try {
        return typeof goCtx.get === 'function' ? goCtx.get(name) : goCtx[name]
      } catch {
        return goCtx[name]
      }
    }

    const warn = (error) => {
      try {
        goCtx.logger?.warn?.(`progress-heartbeat: DSH Go feed failed: ${String(error?.message ?? error)}`)
      } catch {}
    }

    const readSnapshot = (sessionId) => {
      if (typeof sessionId !== 'string') return null
      try {
        const session = service('sessions')?.get?.(sessionId)
        if (!session) return null
        const values = service('sessionProjections')
          ?.getProjections?.(session, [GO_HEARTBEAT_KEY, REPORT_LOG_KEY])?.values
        return values ?? null
      } catch {
        return null
      }
    }

    const readData = (listener, at) => buildProgressGoData(
      readSnapshot(listener.sessionId),
      at,
      listener.locale,
      pageBySession.get(listener.sessionId) ?? 0,
    )

    const flush = (listener) => {
      if (closed || !listeners.has(listener)) return false
      const at = now()
      const data = readData(listener, at)
      const json = JSON.stringify(data)
      if (json === listener.lastJson) return false
      listener.lastJson = json
      listener.lastAt = at
      listener.emit(data)
      return true
    }

    const notify = (listener) => {
      if (closed || !listeners.has(listener) || listener.pending !== null) return
      const remaining = Math.max(0, minGap - (now() - listener.lastAt))
      if (remaining === 0) {
        try { flush(listener) } catch (error) { warn(error) }
        return
      }
      listener.pending = setTimeout(() => {
        listener.pending = null
        if (!closed && listeners.has(listener)) {
          try { flush(listener) } catch (error) { warn(error) }
        }
      }, remaining)
      listener.pending.unref?.()
    }

    const notifySession = (sessionId) => {
      for (const listener of [...listeners]) {
        if (listener.sessionId === sessionId) notify(listener)
      }
    }

    const ensureTicker = () => {
      if (closed || ticker !== null || listeners.size === 0) return
      ticker = setInterval(() => {
        for (const listener of [...listeners]) notify(listener)
      }, tickMs)
      ticker.unref?.()
    }

    const stopListener = (listener) => {
      if (!listeners.delete(listener)) return
      if (listener.pending !== null) {
        clearTimeout(listener.pending)
        listener.pending = null
      }
      if (listeners.size === 0 && ticker !== null) {
        clearInterval(ticker)
        ticker = null
      }
    }

    const addListener = (scope, emit, caps) => {
      if (closed) return () => {}
      const listener = {
        sessionId: typeof scope?.sessionId === 'string' ? scope.sessionId : null,
        locale: caps?.locale ?? '',
        emit,
        lastJson: '',
        lastAt: 0,
        pending: null,
      }
      listeners.add(listener)
      try {
        flush(listener)
      } catch (error) {
        listeners.delete(listener)
        throw error
      }
      ensureTicker()
      return () => stopListener(listener)
    }

    const reportsFor = (sessionId) => {
      const reports = readSnapshot(sessionId)?.[REPORT_LOG_KEY]?.reports
      return Array.isArray(reports) ? reports : []
    }

    const actions = {
      older(scope, event) {
        const w = words(event?.locale)
        const sessionId = scope?.sessionId
        const total = reportsFor(sessionId).length
        if (total === 0) return { toast: w.noReports }
        const { page, pages } = normalizePage(pageBySession.get(sessionId) ?? 0, total)
        if (page >= pages - 1) return { toast: w.atOldest }
        const next = page + 1
        pageBySession.set(sessionId, next)
        notifySession(sessionId)
        return { toast: w.pageChanged(next + 1) }
      },
      newer(scope, event) {
        const w = words(event?.locale)
        const sessionId = scope?.sessionId
        const { page, pages } = normalizePage(pageBySession.get(sessionId) ?? 0, reportsFor(sessionId).length)
        if (page <= 0) return { toast: w.atNewest }
        pageBySession.set(sessionId, page - 1)
        notifySession(sessionId)
        return { toast: w.pageChanged(page) }
      },
      latest(scope, event) {
        const w = words(event?.locale)
        const sessionId = scope?.sessionId
        const { page, pages } = normalizePage(pageBySession.get(sessionId) ?? 0, reportsFor(sessionId).length)
        if (page <= 0) return { toast: w.atNewest }
        pageBySession.set(sessionId, 0)
        notifySession(sessionId)
        return { toast: w.pageChanged(1) }
      },
      copy(scope, event) {
        const w = words(event?.locale)
        const reports = reportsFor(scope?.sessionId)
        const reportId = event?.value && typeof event.value === 'object' ? event.value.reportId : undefined
        const report = reportId === undefined
          ? reports.at(-1)
          : reports.find((entry) => entry.id === reportId)
        if (!report) return { toast: reportId === undefined ? w.noCopy : w.reportMissing }
        return { copy: formatReportCopy(report, event?.locale), toast: w.copied }
      },
    }

    const finish = () => {
      if (closed) return
      closed = true
      if (ticker !== null) {
        clearInterval(ticker)
        ticker = null
      }
      for (const listener of listeners) {
        if (listener.pending !== null) {
          clearTimeout(listener.pending)
          listener.pending = null
        }
      }
      listeners.clear()
      pageBySession.clear()
      try { offChanged() } catch {}
      offChanged = () => {}
    }

    const registry = service('sessionProjections')
    if (typeof registry?.onChanged === 'function') {
      const off = registry.onChanged((session, key) => {
        if (key !== GO_HEARTBEAT_KEY && key !== REPORT_LOG_KEY) return
        notifySession(session?.id ?? session?.sessionId ?? session)
      })
      if (typeof off === 'function') offChanged = off
    } else if (typeof goCtx.on === 'function') {
      const off = goCtx.on('session/event', (session) => {
        notifySession(session?.id ?? session?.sessionId ?? session)
      })
      if (typeof off === 'function') offChanged = off
    }

    dshGo.panel(GO_PANEL_ID, {
      view: (scope, caps) => buildPanelView(caps?.locale),
      data: (scope, emit, caps) => addListener(scope, emit, caps),
      actions,
    })

    const scope = typeof goCtx.effect === 'function' ? goCtx : ctx
    if (typeof scope.effect === 'function') scope.effect(() => finish)
  })
  return true
}
