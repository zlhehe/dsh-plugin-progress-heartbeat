# Progress reports — design notes

This plugin gives a running DSH task a readable voice. Instead of exposing the last line of internal reasoning or only showing an elapsed-time pill, it periodically asks a tool-free auxiliary model call to explain the current objective, progress, and next step in plain language. Reports are viewed in a **separate session tab named Progress reports**.

## Boundaries

- The plugin does not modify DSH source, replace `conversation.composer.dock`, or register a chat-node renderer. Its browser artifact uses `ctx.slots.inject('conversation.view', ...)`, adding the `progress-heartbeat` tab beside Conversation, Trajectory, and the other views.
- Report records are stored through the host's normal `appendPluginRecord` path, but they are not user/assistant messages. The plugin never sends them to the main agent or uses them as tool output.
- Both projections are marked `wire.summary: false`. Their state is read by the separate tab, not folded into conversation context by this plugin.
- The auxiliary call does use the configured model provider and therefore consumes tokens; see [Model call](#model-call).

## Pieces

| Piece | Responsibility |
| --- | --- |
| `lib.js` | Pure state/projection schemas and folding, digest assembly, model prompts, summary parsing, fallback wording, and report-log folding. |
| `index.js` | Host plugin `progress-heartbeat`. Registers projections, tracks live work per session, schedules timers, calls the model, and appends report records. |
| `client.js` | Browser artifact. Adds and renders the independent tab; it never schedules reports, writes data, or calls a model. |
| `locale/en.json`, `locale/zh.json` | Metadata shown by DSH. Interface strings are localized inside `client.js`. |

## Host data

`progressHeartbeat` is a session projection with `stateVersion: 3`:

```js
{
  version: 3, active: false, turn: null, step: null, phase: 'idle',
  pending: [], tools: 0, startedAt: null, reportCount: 0,
  lastReportAt: null, lastReportedTaskKey: null,
  intervalMs: 60000, nextReportAt: null
}
```

When active, `phase` is one of `starting`, `thinking`, `answering`, `tool`, or `reviewing`. `pending` holds the ids of tool calls whose results have not arrived. `nextReportAt` is either `lastReportAt + intervalMs` or, before the first report, `startedAt + 60_000`. Invalid states are rejected by the schema; unrelated events return the same state reference. A finished turn folds back to the initial idle state.

`progressHeartbeatLog` is a second, lightweight projection (`stateVersion: 1`): `{ version: 1, reports: [...] }`, ordered oldest to newest, keeping the latest **200** valid reports. It gives the tab durable history independently of the live countdown, which disappears when a turn ends.

The durable record appended for each report is:

```js
type: 'plugin:progress-heartbeat/report'
data: {
  id, text, phase, at, turn, step, elapsedMs,
  index, intervalMs, nextReportAt, taskKey
}
```

`at` is publication time. `index` is the report number within the turn; `intervalMs` is the interval that begins at this report; `nextReportAt` must equal `at + intervalMs`. The log ignores invalid, duplicate, or out-of-order records.

## Inputs available to the auxiliary call

The reporter watches durable session events and `agent/assistant-stream`. The pure `collectProgressDigest` builds a bounded view from:

- up to four recent real user requests (each about 900 characters);
- up to sixteen current todo items with statuses;
- the last report's `taskKey` and `text` when it belongs to the current turn;
- visible events since the current turn or last report: up to eighteen timeline entries, with the middle summarized if necessary. Tool results are clipped and arguments are described with an allowlist of readable fields rather than blindly included;
- the six pending tool actions and their readable descriptions;
- the current step's reasoning tail (last 3,200 characters) and reply draft tail (last 1,200 characters);
- current phase and elapsed time.

Live text is kept in process memory as ephemeral tails capped at **8,000 characters per buffer**. The host resets it on new steps/turns and discards trackers, buffers, and timers when a turn ends, the session is detached, or the plugin disposes. Only the model-written summary and semantic task label go into the durable report. See the privacy caveat in [README.zh.md](../README.zh.md): normal DSH persistence of the conversation is separate.

## Model call

At the due time, `summarizeProgress` resolves the provider/model from the session agent's current selection (or `agentDefaultModel.currentSelection()` before one exists), then obtains `ctx.llm.prepareCall` with `maxTokens: 1000`. It selects the lightest advertised reasoning effort (`off`/`none`/`disabled`/`minimal`/`low`, then the default, then the first), and streams a single user prompt with a system instruction. The request uses the session id and `purpose: 'progress-heartbeat'`; it supplies no tools.

The system prompt asks for an independent plain-language update of two to five sentences (normally about 120–360 characters, at most 600). It guides the model through a coherent chain of information — user goal and context, substantive progress completed so far, what is being thought through or worked on now, then any evidenced problem, limitation, or next step — while explicitly allowing it to omit parts unsupported by the digest. Headings, bullets, template phrasing, invented blockers, and invented success are forbidden. It also requires translating internal commands and filenames into user-readable actions, not quoting internal drafts, omitting secrets, and reusing the previous semantic `task` label when the same work continues. The response must be JSON in this shape, with fences or a short wrapper tolerated:

```json
{ "task": "稳定的当前任务短语", "summary": "可直接展示给用户的自然语言进度汇报" }
```

`parseSummaryResponse` normalizes the task label by Unicode normalization, lower-casing, and removing spaces/punctuation for comparison, and sanitizes formatting/newlines from the summary. It rejects non-JSON output, tool-call requests, truncated (`max-tokens`) responses, error/aborted finishes, empty text, and raw prose after the retries below. Plain internal reasoning is never accepted as a report. Only the sanitized text and task key are returned from the call.

The fallback uses only safe digest material to produce a cautious generic sentence. It may say that the assistant is organizing a reply or carrying out an operation; it does not leak raw reasoning or make claims of completion.

## Timing, retry, and task identity

Constants: `BASE_INTERVAL_MS = 60_000`, `REPEAT_INTERVAL_MS = 120_000`, `RETRY_MS = 10_000`, `MAX_SUMMARY_ATTEMPTS = 2`, timeout `30_000 ms`, report log limit `200`.

1. `turn/start` creates a fresh active state with the first due time one minute later. Steps, reasoning, tool calls, and phase changes do **not** move that time.
2. When the timer fires, the reporter sets its in-flight guard, builds the digest, and invokes the auxiliary model. The model returns a summary plus a normalized semantic task label.
3. `commitReport` chooses the next interval: **120 seconds** when that label equals the previous report's label (both already normalized); otherwise **60 seconds**. First report: one minute. A changed label therefore resets the next interval to one minute *from this report*; it does not immediately publish an extra report.
4. The report is anchored at `Math.max(now, state.nextReportAt)`, the moment it is actually committed. A slow model delays publishing rather than back-dating it or causing catch-up bursts.
5. If a summary attempt fails (network error, timeout after 30 seconds, tool request, truncated reply, invalid JSON/text), the tracker waits 10 seconds and tries again. After two failed attempts it writes the cautious local fallback instead. The summary is not accepted after a timeout when a late reply could still arrive.
6. A failed write retries after 10 seconds, retaining the previous report baseline. Only one report/summary operation can be in flight per session.
7. Ending the turn, disposing the plugin, or replacing a session tracker aborts an active call and prevents a late write. A new user instruction or a non-empty todo update pulls a two-minute wait back to the one-minute boundary measured from the last report (if that boundary has already passed, the next timer opportunity is eligible immediately). Runtime reminders and other non-user messages do not reset it.

`foldProgress` independently revalidates this cadence when durable events replay: a report record must match the current turn and next sequential index, not precede the due time, and carry the interval implied by comparing its task key with the previous report. This lets a reloaded host restore a live tracker from the session log without counting old records twice or fast-forwarding an unchanged task back to one minute.

## Browser view

`client.js` registers `{ id: 'progress-heartbeat', order: 10, label: localized tab label }` through `conversation.view`, and injects its component with `sessions`, `session`, `projections`, and `locale` services. It reads `progressHeartbeat`, `progressHeartbeatLog`, and the runtime's `running` flag.

- While active, a live header shows the phase badge, current turn/step, elapsed time, and a countdown to the next report. It distinguishes an unchanged task's two-minute rhythm from a one-minute rhythm.
- History cards are newest first. Each displays its number, localized phase, turn/step, local publication time, text, elapsed time at publication, and a cadence footnote. The snapshot wording and phase remain fixed when UI language changes or later reports arrive.
- Header metadata uses the existing locale service, re-rendering labels in Chinese or English. The reports themselves are not translated after storage.
- A one-second clock runs only while the component is mounted, the session is running, and the projection is active. The host owns the reporting timer; hiding the tab or closing the browser does not pause or duplicate report generation.
- Accessibility: the active view exposes the live status text, each report as a list item with readable label, and a persistent polite live region that announces new committed reports rather than ticking counters. When idle/stopped, the countdown is removed while stored cards remain readable.

## Verification and limits

Automated tests in `test/projection.test.js` cover projection validation/folding, semantic summary parsing and fallback, same-task backoff, changed-task reset, user/todo boundary behavior, one in-flight request, retries, timeouts, late errors after abort, write failure recovery, hydration, disposal, and host wiring. `test/client.test.js` mounts the real browser artifact against a lightweight hook harness to check the sole `conversation.view` registration, localization, countdown behavior, newest-first history, stable wording, and idle/loading states.

The real desktop check must confirm three things beyond unit tests: the loaded bundle exposes a separate tab (not a chat card or dock), host records in the copied release can be replayed for history, and a running task publishes natural-language model summaries. Historical v1/v2 records remain valid as plain history, but their wording reflects the old extract-based implementation; only reports produced after v1.3 is loaded represent the summarized behaviour.
