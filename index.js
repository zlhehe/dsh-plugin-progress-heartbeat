/**
 * Host half of Progress heartbeat.
 *
 * Durable session events drive a browser projection and a small scheduler.
 * When a report is due, the reporter writes a fresh natural-language update
 * with an auxiliary model call, then stores only that short summary in the
 * session as a plugin record. It never enters model context, never calls a
 * tool and never appends a message to the main conversation.
 */
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BASE_INTERVAL_MS,
  RECORD_TYPE,
  REPEAT_INTERVAL_MS,
  SUMMARY_SYSTEM_PROMPT,
  buildFallbackSummary,
  buildSummaryPrompt,
  chooseSummaryEffort,
  collectProgressDigest,
  describeToolCall,
  foldProgress,
  initProgressState,
  parseProgressState,
  parseReportData,
  parseSummaryResponse,
  progressHeartbeatProjection,
  progressReportLogProjection,
  setProgressPhase,
} from './lib.js'
import { installDshGo } from './go.js'

export {
  progressHeartbeatProjection,
  progressReportLogProjection,
  parseProgressState,
  parseProgressReportLog,
} from './lib.js'
export const PROGRESS_KEY = 'progressHeartbeat'
export const name = 'progress-heartbeat'
export const inject = ['sessionProjections', 'sessions']

const RETRY_MS = 10_000
const MAX_SUMMARY_ATTEMPTS = 2
const SUMMARY_TIMEOUT_MS = 30_000
const SUMMARY_MAX_TOKENS = 1000
const MAX_BUFFER = 8_000

let writerPromise
async function loadWriter() {
  if (!writerPromise) {
    writerPromise = (async () => {
      const problems = []
      try {
        const module = await import('@deepseek-ai/dsh-session-store')
        if (typeof module.appendPluginRecord === 'function') return module.appendPluginRecord
        problems.push('runtime export is missing')
      } catch (error) {
        problems.push(String(error?.message ?? error))
      }
      try {
        const resources = process.resourcesPath || join(dirname(process.execPath), 'resources')
        const entry = join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js')
        const module = await import(pathToFileURL(entry).href)
        if (typeof module.appendPluginRecord === 'function') return module.appendPluginRecord
        problems.push('app.asar export is missing')
      } catch (error) {
        problems.push(String(error?.message ?? error))
      }
      throw new Error(`progress-heartbeat cannot load the DSH session writer: ${problems.join(' | ')}`)
    })()
    writerPromise.catch(() => { writerPromise = undefined })
  }
  return writerPromise
}

function resultCallId(data) {
  const message = data?.message && typeof data.message === 'object' ? data.message : {}
  const source = message.source && typeof message.source === 'object' ? message.source : {}
  if (typeof message.toolCallId === 'string') return message.toolCallId
  if (typeof source.callId === 'string') return source.callId
  return null
}

function trailing(current, delta) {
  if (typeof delta !== 'string' || delta.length === 0) return current
  const next = current + delta
  return next.length > MAX_BUFFER ? next.slice(-MAX_BUFFER) : next
}

function reasonOf(signal, fallback) {
  return signal?.reason instanceof Error ? signal.reason : new Error(fallback)
}

function rejectOnAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(reasonOf(signal, 'progress report aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(reasonOf(signal, 'progress report aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((value) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

/** Use the same route as the session's live agent; a default is available before its first turn. */
export function resolveSummaryRoute(ctx, sessionId) {
  let agent
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    agent = agents?.get?.(sessionId)
  } catch {
    agent = undefined
  }
  let selection
  try { selection = agent?.model?.current?.() } catch {}
  if (!selection) {
    try {
      const settings = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : ctx.agentDefaultModel
      selection = settings?.currentSelection?.()
    } catch {}
  }
  if (typeof selection?.provider !== 'string' || typeof selection?.model !== 'string'
    || selection.provider.length === 0 || selection.model.length === 0) {
    throw new Error('no model route is available for the progress summary')
  }
  return { provider: selection.provider, model: selection.model }
}

/**
 * One private, tool-free model request. The transcript is built from durable
 * events plus an in-memory live tail and is sent only to this auxiliary call.
 * Only the validated short summary returns to the caller.
 */
export async function summarizeProgress(ctx, session, state, live, signal) {
  if (signal?.aborted) throw reasonOf(signal, 'progress report aborted')
  let llm
  try { llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm } catch { llm = undefined }
  if (!llm || typeof llm.prepareCall !== 'function') throw new Error('the DSH llm service is unavailable')
  if (typeof session?.snapshotEvents !== 'function') throw new Error('the live session does not expose its event snapshot')
  const route = resolveSummaryRoute(ctx, session.id)
  const events = session.snapshotEvents()
  const digest = collectProgressDigest(events, state, live)
  const prompt = buildSummaryPrompt(digest)
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: SUMMARY_MAX_TOKENS },
    signal,
    (controls, modelInfo) => {
      const effort = chooseSummaryEffort(modelInfo)
      return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
    },
  )
  if (signal?.aborted) throw reasonOf(signal, 'progress report aborted')
  const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
  let text = ''
  let blockText = ''
  let finish
  for await (const chunk of call.stream({
    ...call.config,
    system: SUMMARY_SYSTEM_PROMPT,
    messages,
    sessionId: session.id,
    purpose: 'progress-heartbeat',
    signal,
  })) {
    if (signal?.aborted) throw reasonOf(signal, 'progress report aborted')
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk?.type === 'block-end' && !blockText) {
      const block = chunk.block ?? chunk.content
      if (block?.type === 'text' && typeof block.text === 'string') blockText = block.text
    } else if (chunk?.type === 'finish') {
      finish = chunk.reason ?? chunk
    }
  }
  if (signal?.aborted) throw reasonOf(signal, 'progress report aborted')
  const finishKind = finish?.kind
  const raw = text.trim().length > 0 ? text : blockText
  if (finishKind === 'error' || finishKind === 'aborted') {
    const failure = finish?.failure
    const detail = failure?.message ?? failure?.code ?? finishKind
    throw new Error(`progress summary request failed: ${String(detail)}`)
  }
  if (finishKind === 'tool-calls') throw new Error('progress summary unexpectedly requested a tool')
  if (finishKind === 'max-tokens') throw new Error(`progress summary was cut off after ${raw.length} characters`)
  const parsed = parseSummaryResponse(raw)
  if (parsed !== null) return parsed
  throw new Error(`progress summary returned invalid JSON (${raw.length} visible characters)`)
}

/** Per-session live tracker. Only a small tail of ephemeral text is kept in memory. */
export class ProgressReporter {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle))
    this.appendRecord = options.appendRecord ?? null
    this.summarize = options.summarize ?? null
    this.retryMs = options.retryMs ?? RETRY_MS
    this.timeoutMs = options.timeoutMs ?? SUMMARY_TIMEOUT_MS
    this.trackers = new Map()
    this.disposed = false
    this.offEvent = null
    this.offStream = null
  }

  start() {
    const ctx = this.ctx
    this.offEvent = ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    this.offStream = ctx.on('agent/assistant-stream', (payload) => this.onStream(payload))
    for (const session of ctx.sessions.list()) this.hydrate(session)
    return this
  }

  /** Rebuild state from the authoritative log, then join the live timer schedule. */
  hydrate(session) {
    if (this.disposed || typeof session?.id !== 'string') return
    try {
      const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      let state = initProgressState()
      const toolActions = new Map()
      for (const event of events) {
        if (!event || typeof event !== 'object') continue
        if (event.type === 'tool/call') {
          const data = event.data ?? {}
          if (typeof data.callId === 'string' && typeof data.name === 'string') {
            toolActions.set(data.callId, describeToolCall(data.name, data.arguments))
          }
        } else if (event.type === 'tool/result') {
          const id = resultCallId(event.data)
          if (id !== null) toolActions.delete(id)
        } else if (event.type === 'turn/start' || event.type === 'turn/end') {
          toolActions.clear()
        }
        state = foldProgress(state, event)
      }
      parseProgressState(state)
      if (this.trackers.has(session.id)) this.discard(this.trackers.get(session.id))
      // Finished history is already represented by the durable projection.
      // Keeping an in-memory tracker for every old session would grow forever;
      // the next turn/start event recreates one on demand.
      if (!state.active) return
      const tracker = this.newTracker(session, state)
      tracker.toolActions = toolActions
      this.trackers.set(session.id, tracker)
      this.syncTimer(tracker)
    } catch (error) {
      this.warn(`could not restore session ${session.id}: ${String(error?.message ?? error)}`)
    }
  }

  newTracker(session, state) {
    return {
      id: session.id, session, state,
      reasoning: '', output: '', attemptId: null,
      toolActions: new Map(), timer: null, dueAt: null, retryAt: null, busy: false,
      abortController: null, summaryFailures: 0, lastSummaryDegraded: false,
    }
  }

  /** Stop everything owned by one tracker; safe while its summary request is in flight. */
  discard(tracker) {
    this.clear(tracker)
    if (tracker.abortController) {
      try { tracker.abortController.abort(new Error('progress tracker closed')) } catch {}
      tracker.abortController = null
    }
    this.trackers.delete(tracker.id)
  }

  onSessionEvent(session, event) {
    if (this.disposed || typeof session?.id !== 'string' || !event || typeof event.type !== 'string') return
    // The projection folds this record independently; the live tracker applies
    // it exactly once after the synchronous append below returns.
    if (event.type === RECORD_TYPE) return
    let tracker = this.trackers.get(session.id)
    if (!tracker) {
      const before = initProgressState()
      const state = foldProgress(before, event)
      if (state === before) return
      tracker = this.newTracker(session, state)
      this.trackers.set(session.id, tracker)
    }
    const next = foldProgress(tracker.state, event)
    if (next === tracker.state) return
    tracker.state = next
    const data = event.data && typeof event.data === 'object' ? event.data : {}

    if (event.type === 'turn/start') {
      tracker.reasoning = ''
      tracker.output = ''
      tracker.attemptId = null
      tracker.toolActions.clear()
      tracker.retryAt = null
      tracker.summaryFailures = 0
    } else if (event.type === 'step/start') {
      tracker.reasoning = ''
      tracker.output = ''
      tracker.attemptId = null
    } else if (event.type === 'tool/call') {
      if (typeof data.callId === 'string' && typeof data.name === 'string') {
        tracker.toolActions.set(data.callId, describeToolCall(data.name, data.arguments))
      }
    } else if (event.type === 'tool/result') {
      const id = resultCallId(data)
      if (id !== null) tracker.toolActions.delete(id)
    } else if (event.type === 'turn/end') {
      tracker.reasoning = ''
      tracker.output = ''
      tracker.toolActions.clear()
      this.discard(tracker)
      return
    }

    if (next.active) this.syncTimer(tracker)
    else this.clear(tracker)
  }

  /**
   * Live reasoning and answer text are transient; only a bounded suffix is
   * kept. The durable message/tool events still determine the final phases.
   */
  onStream(payload) {
    if (this.disposed || !payload || typeof payload !== 'object') return
    const agent = payload.agent
    const frame = payload.frame
    const id = agent?.session?.id
    if (typeof id !== 'string' || !frame || typeof frame !== 'object') return
    const tracker = this.trackers.get(id)
    if (!tracker?.state.active) return
    const state = tracker.state

    if (frame.type === 'start') {
      if (frame.turn !== state.turn || (state.step !== null && frame.step !== state.step)) return
      tracker.attemptId = frame.attemptId
      tracker.reasoning = ''
      tracker.output = ''
      this.applyLivePhase(tracker, 'thinking')
      return
    }
    if (frame.type !== 'chunk' || frame.attemptId !== tracker.attemptId) return
    if (frame.turn !== undefined && frame.turn !== state.turn) return
    if (frame.step !== undefined && state.step !== null && frame.step !== state.step) return
    const chunk = frame.chunk
    if (!chunk || typeof chunk !== 'object' || typeof chunk.text !== 'string') return
    if (chunk.type === 'reasoning-delta') {
      tracker.reasoning = trailing(tracker.reasoning, chunk.text)
      this.applyLivePhase(tracker, 'thinking')
    } else if (chunk.type === 'text-delta') {
      tracker.output = trailing(tracker.output, chunk.text)
      this.applyLivePhase(tracker, 'answering')
    }
  }

  applyLivePhase(tracker, phase) {
    const next = setProgressPhase(tracker.state, phase, this.now())
    if (next === tracker.state) return
    tracker.state = next
    this.syncTimer(tracker)
  }

  actions(tracker) {
    const actions = []
    for (const id of tracker.state.pending) {
      const action = tracker.toolActions.get(id)
      if (typeof action === 'string' && action.length > 0) actions.push(action)
    }
    return actions
  }

  arm(tracker, at) {
    if (this.disposed) return
    if (tracker.timer !== null) this.clearTimer(tracker.timer)
    tracker.timer = this.setTimer(() => {
      tracker.timer = null
      if (this.disposed) return
      void this.due(tracker.id).catch((error) => this.warn(`report timer failed: ${String(error?.message ?? error)}`))
    }, Math.max(0, at - this.now()))
    tracker.dueAt = at
    if (tracker.timer && typeof tracker.timer.unref === 'function') tracker.timer.unref()
  }

  syncTimer(tracker) {
    if (!tracker.state.active) {
      this.clear(tracker)
      return
    }
    // A due callback owns the next scheduling decision while it awaits the
    // model. Firing events during it takes no timer and cannot lose a request.
    if (tracker.busy) return
    let at = Math.max(this.now(), tracker.state.nextReportAt)
    if (tracker.retryAt !== null) at = Math.max(at, tracker.retryAt)
    if (tracker.timer !== null && tracker.dueAt === at) return
    this.arm(tracker, at)
  }

  clear(tracker) {
    if (tracker.timer !== null) this.clearTimer(tracker.timer)
    tracker.timer = null
    tracker.dueAt = null
  }

  isCurrent(id, tracker) {
    return !this.disposed && this.trackers.get(id) === tracker && tracker.state.active
  }

  commitReport(tracker, summary, at) {
    const state = tracker.state
    if (!state.active) return false
    const intervalMs = state.lastReportedTaskKey !== null && state.lastReportedTaskKey === summary.taskKey
      ? REPEAT_INTERVAL_MS
      : BASE_INTERVAL_MS
    const report = parseReportData({
      id: `ph-${state.turn}-${state.reportCount + 1}-${at}`,
      text: summary.text,
      phase: state.phase,
      at,
      turn: state.turn,
      step: state.step,
      elapsedMs: Math.max(0, at - state.startedAt),
      index: state.reportCount + 1,
      intervalMs,
      nextReportAt: at + intervalMs,
      taskKey: summary.taskKey,
    })
    let writer = this.appendRecord
    if (typeof writer !== 'function') {
      // The writer is normally resolved before a request is sent. Supporting
      // the async case here keeps tests and custom hosts straightforward.
      return loadWriter().then((resolved) => {
        if (!this.isCurrent(tracker.id, tracker)) return false
        resolved(tracker.session, RECORD_TYPE, report)
        return this.finishCommit(tracker, state, report)
      })
    }
    writer(tracker.session, RECORD_TYPE, report)
    return this.finishCommit(tracker, state, report)
  }

  finishCommit(tracker, state, report) {
    tracker.state = {
      ...state,
      reportCount: report.index,
      lastReportAt: report.at,
      lastReportedTaskKey: report.taskKey,
      intervalMs: report.intervalMs,
      nextReportAt: report.nextReportAt,
    }
    tracker.retryAt = null
    tracker.summaryFailures = 0
    return true
  }

  /** Called only from a timer callback: never reentrant with a session write. */
  async due(id) {
    const tracker = this.trackers.get(id)
    if (!tracker || this.disposed || !tracker.state.active || tracker.busy) return
    const before = this.now()
    if (before < tracker.state.nextReportAt || (tracker.retryAt !== null && before < tracker.retryAt)) {
      this.syncTimer(tracker)
      return
    }
    tracker.busy = true
    const controller = new AbortController()
    tracker.abortController = controller
    let lastFailure = ''
    let usedFallback = false
    try {
      let summary
      const request = async () => {
        const state = tracker.state
        const live = {
          reasoning: tracker.reasoning,
          output: tracker.output,
          now: this.now(),
          pendingActions: this.actions(tracker),
        }
        if (typeof this.summarize === 'function') return this.summarize(tracker, live, controller.signal)
        return summarizeProgress(this.ctx, tracker.session, state, live, controller.signal)
      }
      try {
        const requestPromise = request()
        const timeout = setTimeout(
          () => controller.abort(new Error(`progress summary timed out after ${this.timeoutMs}ms`)),
          this.timeoutMs,
        )
        if (typeof timeout.unref === 'function') timeout.unref()
        try {
          summary = await rejectOnAbort(requestPromise, controller.signal)
        } finally {
          clearTimeout(timeout)
        }
      } catch (error) {
        // A closed tracker is an expected abort, not a failed report. Keep
        // quiet here because the turn may already have ended normally.
        if (!this.isCurrent(id, tracker) || controller.signal.reason?.message === 'progress tracker closed') return
        lastFailure = String(error?.message ?? error)
        tracker.summaryFailures += 1
        if (tracker.summaryFailures < MAX_SUMMARY_ATTEMPTS) {
          tracker.retryAt = this.now() + this.retryMs
          this.warn(`progress summary attempt ${tracker.summaryFailures} failed; retrying: ${lastFailure}`)
          return
        }
        this.warn(`progress summary failed twice; showing a cautious status instead: ${lastFailure}`)
        const state = tracker.state
        summary = buildFallbackSummary(collectProgressDigest(
          tracker.session.snapshotEvents(), state, {
            reasoning: tracker.reasoning,
            output: tracker.output,
            now: this.now(),
            pendingActions: this.actions(tracker),
          },
        ), state)
        usedFallback = true
      }
      // A timed-out summary request may fall through to a local, cautious
      // status. That fallback is safe to publish even though the controller
      // that timed out the request is aborted. Turn-end/dispose still win
      // through isCurrent, and a late model answer never uses this exception.
      if (!this.isCurrent(id, tracker) || (controller.signal.aborted && !usedFallback)) return
      if (!summary || typeof summary.taskKey !== 'string' || typeof summary.text !== 'string') {
        throw new Error('progress reporter received an invalid summary')
      }
      // Anchor to the moment the report is actually published. A slow model
      // can delay a report, but can never schedule it in the past or flood.
      const at = Math.max(this.now(), tracker.state.nextReportAt)
      await this.commitReport(tracker, summary, at)
      tracker.lastSummaryDegraded = summary.degraded === true
    } catch (error) {
      // A write failure retries with the same already-generated text next time
      // (a fresh summary will be generated). Never surface an unhandled task.
      tracker.retryAt = this.now() + this.retryMs
      this.warn(`could not write a progress report: ${String(error?.message ?? error)}`)
    } finally {
      if (tracker.abortController === controller) tracker.abortController = null
      tracker.busy = false
      if (this.trackers.get(id) === tracker && tracker.state.active) this.syncTimer(tracker)
      else this.clear(tracker)
    }
  }

  warn(message) {
    try {
      if (typeof this.ctx.logger?.warn === 'function') this.ctx.logger.warn(`progress-heartbeat: ${message}`)
    } catch {
      // Logging must never break the timer or the host event dispatcher.
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const tracker of [...this.trackers.values()]) this.discard(tracker)
    this.trackers.clear()
    try { this.offEvent?.() } catch {}
    try { this.offStream?.() } catch {}
    this.offEvent = null
    this.offStream = null
  }
}

export async function apply(ctx) {
  installDshGo(ctx)
  // The Web/Desktop host injects the projection services declared above.
  // DSH Go's isolated plugin loader checks this half without those services;
  // in that case still register the native bridge, but no reporter is needed.
  if (typeof ctx.sessionProjections?.register !== 'function') return
  await ctx.sessionProjections.register(progressHeartbeatProjection)
  await ctx.sessionProjections.register(progressReportLogProjection)
  const reporter = new ProgressReporter(ctx)
  reporter.start()
  ctx.effect(() => () => reporter.dispose())
}
