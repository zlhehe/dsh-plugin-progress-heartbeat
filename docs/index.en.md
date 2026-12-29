# Progress reports — design notes

[简体中文](index.md) | English

This plugin gives a running DSH task a readable voice. Instead of exposing the last line of internal reasoning or only showing an elapsed-time pill, it periodically asks a tool-free auxiliary model call to explain the current objective, progress, and next step in plain language. On DSH Web/desktop, reports are viewed in a **separate session tab named Progress reports**; on DSH Go, they appear in a native panel of the same name.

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
| `go.js` | Native DSH Go adapter. Registers a panel through the `dshGo` bridge, reads existing projections only, and handles display clocks, paging, and copying; it schedules no reports or model calls. |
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

`progressHeartbeatLog` is a second, lightweight projection (`stateVersion: 2`). Reports stay ordered oldest to newest and only the latest **200** valid reports are kept:

```js
{
  version: 2,
  reports: [{ id, text, phase, at, turn, step, elapsedMs, index,
              intervalMs, nextReportAt, taskKey, requestId }],
  questions: [{ id, text, attachments, truncated }]
}
```

`questions` holds bounded, display-only previews of **real user questions** and `requestId` links each report to the latest one. It gives the tab durable history and question context independently of the live countdown, which disappears when a turn ends. Version 1 logs are treated as stale and replaced by a fresh version-2 projection when the next event is folded.

The durable record appended for each report is:

```js
type: 'plugin:progress-heartbeat/report'
data: {
  id, text, phase, at, turn, step, elapsedMs,
  index, intervalMs, nextReportAt, taskKey
}
```

`at` is publication time. `index` is the report number within the turn; `intervalMs` is the interval that begins at this report; `nextReportAt` must equal `at + intervalMs`. The log ignores invalid, duplicate, or out-of-order records.

## Question attribution and legacy history

- Only `user/message` events whose `data.source.kind === 'user'` create a question. Runtime reminders, automatic goal continuations, tool results, and other non-user messages never start a new group. Steering messages are user questions even when they arrive in the middle of a DSH turn.
- `readUserQuestion` reads string or block-array content, collects text blocks, counts other blocks as attachments, collapses whitespace, and keeps at most **240 Unicode code points**. It stores `{ id, text, attachments, truncated }`; empty/whitespace-only messages without attachments are ignored, and attachment payloads are never copied.
- The projection numbers real questions in order within the session. A report is attributed to the latest question seen before it, even across an automatic turn/start. If no real user question has been seen, `requestId` is `null`. Once a question exists, a report without that link is considered malformed.
- When 200 reports are exceeded, old questions are dropped too. Only questions referenced by retained reports, plus the current latest question, remain, so the preview storage stays bounded.
- Existing reports with `requestId: null` are v1.3.2-and-earlier history. The UI keeps them in separate “Earlier history · turn N” groups (by their original turn) and never mixes them with an attributed question. Old logs do not gain invented question text.

## Inputs available to the auxiliary call

The reporter watches durable session events and `agent/assistant-stream`. The pure `collectProgressDigest` builds a bounded view from:

- up to four recent real user requests (each about 900 characters);
- up to sixteen current todo items with statuses;
- the last report's `taskKey` and `text` when it belongs to the current turn;
- visible events since the current turn or last report: up to eighteen timeline entries, with the middle summarized if necessary. Tool results are clipped and arguments are described with an allowlist of readable fields rather than blindly included;
- the six pending tool actions and their readable descriptions;
- the current step's reasoning tail (last 3,200 characters) and reply draft tail (last 1,200 characters);
- current phase and elapsed time.

Live text is kept in process memory as ephemeral tails capped at **8,000 characters per buffer**. The host resets it on new steps/turns and discards trackers, buffers, and timers when a turn ends, the session is detached, or the plugin disposes. Only the model-written summary and semantic task label go into the durable report. See the privacy caveat in [README.md](../README.md): normal DSH persistence of the conversation is separate.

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

- While active, a live status card shows the phase badge, step, elapsed time, a countdown to the next report, and the latest question's number, Current badge, and preview. It distinguishes an unchanged task's two-minute rhythm from a one-minute rhythm.
- History is grouped by question. A group header shows “Question N” (or the legacy “Earlier history · turn N”), the Current badge when the task is active on the latest question, the bounded prompt preview with attachment count, and how many reports it contains. Groups are ordered chronologically by their first report; reports inside a group keep oldest-to-newest order, numbered locally from #1 top to #n bottom. Thus the newest report is always at the bottom, like the conversation. The page renders no separate title, explanation, privacy badge, ordering hint, or global report count. Each card displays its group-local number, localized phase, step, local publication time, text, elapsed time at publication, and cadence footnote. Stored wording and phase stay fixed when UI language changes or later reports arrive.
- With two or more question groups, a report jump rail appears at the left edge with one mark per question in the same chronological order. Each mark is a real button with a localized accessible label and targets the group's first report (#1). Clicking it (or pressing Enter/Space while focused) marks the group active and scrolls the report body so that first card is 18 px below the viewport top (`scrollTop + anchor.top - scroller.top - 18`). Focus or hover opens a small preview of the question and that first report's number, phase, time, and bounded excerpt. The rail has its own scroll area when history is long, with edge fades. A recent jump keeps its selected group while the scroll settles; scrolling the rail alone does not change the selection.
- The view opts into ConversationRoot's composer-overlay layout with `data-conversation-composer-overlay` and `isolation: isolate`. ConversationRoot can then constrain the conversation's outer scroll body and `.dsh-ph-view` gets a real viewport-height flex column. The `.dsh-ph-body` marked by `data-dsh-progress-body` is the `position: relative; display: flex; flex: 1 1 0; min-height: 0` main area containing the `.dsh-ph-scroll` reading region and the rail as siblings. The page renders no separate header, explanation, privacy badge, or global report count. The live status card and question-grouped reports both live inside `.dsh-ph-scroll`; `.dsh-ph-log` is identified by a localized `aria-label`. The scroller has 16 px of top padding and bottom padding for `--dsh-composer-height`. The old outer root can retain a nonzero `scrollTop` after hot reload, so its ref resets that value to zero. The rail and scroller are siblings inside `.dsh-ph-body`, so the rail stays centred in the reading area while reports scroll. The jump is smooth unless reduced motion is requested.
- The measured layout effect runs when the question/report signature changes. On the first measured layout, and whenever the reader is following the tail, it aligns `scrollTop` with `scrollHeight` so the newest report is visible at the bottom. A scroll event computes `scrollHeight - scrollTop - clientHeight`; within 24 px of the bottom counts as following the tail, otherwise it is suspended. While suspended, appending reports leaves the viewport where it is; returning to the bottom resumes following. When the jump is still pending, the scroll handler preserves the chosen group until its anchor reaches the reading band. This uses the same top-to-bottom model as the chat view.
- Live status, group, and jump-rail labels use the existing locale service, re-rendering in Chinese or English. The reports themselves are not translated after storage.
- A one-second clock runs only while the component is mounted, the session is running, and the projection is active. The host owns the reporting timer; hiding the tab or closing the browser does not pause or duplicate report generation.
- Accessibility: the active view exposes the live status text, each report as a list item with readable label, and a persistent polite live region that announces new committed reports rather than ticking counters. When idle/stopped, the countdown is removed while stored cards remain readable.

## Native DSH Go surface

- The `dshGo` manifest in `package.json` (protocol v1) declares only a `reports` panel at `session.tab`. The App shows it only while it can reach a compatible native-plugin bridge. The Web/desktop `client.js` and DSH Go's declarative UI are separate surfaces. The App does not execute plugin JavaScript; `go.js` runs on the host. DSH Go hides composer strips while work is running, so the plugin does not register a `composer.strip` that would be unavailable or linger as an idle notice.
- `installDshGo(ctx)` is called at the start of `apply` and registers contributions from inside `ctx.inject(['dshGo'], ...)`. Desktop hosts without that service do not enter the callback. `apply` still attempts to register the report projections first; an isolated checker host without the projection registry returns early, leaving the native contributions available for validation.
- The panel `view` is a v2 `stack`: an introduction, a `callout` bound to `data.live`, an overview text bound to `data.overview`, a `timeline` bound to `data.reports`, an `actions` row bound to `data.actions`, and fixed privacy text. `data` reads `sessions.get` and `sessionProjections.getProjections(session, ['progressHeartbeat', 'progressHeartbeatLog']).values`, then builds Chinese or English data for the current locale. It registers no projection and does not modify the main conversation. Bindings resolve before drawing, so `timeline.items` receives the plain report-entry array.
- The panel shows six reports per page, grouped by request and oldest-to-newest inside each group, starting on the newest page; the current question is marked. Each timeline entry is labelled with the question title and report number and phase. Its `children` contain, in order, the first-seen question preview, the full report body, the time plus elapsed/step details, and that report's own copy action (`{ id: 'copy', args: { reportId } }`). The data adapter clips text only at DSH Go's 2,000-code-point text limit, not at the 200-character list-title/subtitle limit, so full reports remain readable. `overview` reports the total, page position, and “newest at the bottom”. The `older`, `newer`, and `latest` actions only change per-session paging state and push the new page to data subscribers; boundary presses return a toast. `copy` returns a report copy of at most 8,000 characters plus a toast. Paging state lives only in the running adapter and is not persisted.
- While any panel subscription exists, each listener gets an immediate first frame, then a one-second display clock refreshes it; unchanged JSON is not pushed. Projection changes arrive through `sessionProjections.onChanged` (only the two relevant keys), coalesced for 250 ms; if registry events are unavailable, the adapter falls back to `session/event`. Unsubscribing or plugin effect cleanup stops listeners, timers, and paging state.

## Verification and limits

Automated tests in `test/projection.test.js` cover projection validation/folding, semantic summary parsing and fallback, same-task backoff, changed-task reset, user/todo boundary behavior, one in-flight request, retries, timeouts, late errors after abort, write failure recovery, hydration, disposal, and host wiring. `test/client.test.js` mounts the real browser artifact against a lightweight hook harness to check the sole `conversation.view` registration, localization, countdown behavior, chronological question grouping and legacy fallback, one jump mark per question, labels, first-report previews, active marker, focus/hover dismissal, that clicking targets only the anchor of report #1 and computes the expected scroll position, opening at the newest bottom, following new reports only while the reader stays at the bottom, the layout that omits the removed title/explanation/privacy badge/count hint and leaves only the reading region and rail, and the composer-overlay scrollport contract, plus stable wording and idle/loading states. `test/dsh-go.test.js` uses the official DSH Go plugin SDK's `createTestHost` to check the manifest, bilingual native views, full report bodies in the v2 timeline, paging, copying, live projection updates, the display clock, and unsubscription, and to exercise the isolated `check.mjs --load` path.

This environment has run only the plugin SDK's manifest, view, simulated-host, and unit checks. It has not connected to a real DSH Go App or bridge; passing `--load` is not a device test. After installing in DSH Go, still confirm on an App with a reachable bridge that the panel and full report bodies render and that paging and copying work.

The real desktop check must confirm three things beyond unit tests: the loaded bundle exposes a separate tab (not a chat card or dock), reports are actually grouped under the corresponding user question and survive reload, and a running task publishes natural-language model summaries. Historical v1/v2 records remain valid as plain history, but their wording reflects the old extract-based implementation; only reports produced after v1.3 is loaded represent the summarized behaviour.
