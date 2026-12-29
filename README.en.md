# Progress reports

[简体中文](README.md) | English

A progress-reporting plugin for **DSH Web/desktop and DSH Go** that explains **what a long-running task is thinking about and doing**, in plain language — not just a generic “running” indicator.

On DSH Web/desktop, reports live in a dedicated **Progress reports** tab at the top of the session. On DSH Go, the same reports appear in a native **Progress reports** panel with live status, full reports grouped by question, paging, and copying. Reports are not chat messages and are never injected into the main model's context.

## What you see

- **A live panel while work is running**: current phase, step, elapsed time, a countdown to the next report, and the number and short preview of the question being answered. When an unchanged task settles into the two-minute rhythm, the panel says so.
- **History grouped by the real user question**. Each group shows a question number, a preview of the user's wording (up to 240 characters, then an ellipsis; attachments are counted but not copied), a Current badge, and its report count. Like the conversation page, questions run from top to bottom in chronological order, with newer questions below. Within a group, reports are numbered from #1 downward, so the **newest report is at the very bottom**. Numbering restarts at #1 for each question. For example:

  > **Question 1** · 2 reports
  > Put the progress reports in chronological order, with old reports above and the newest report at the bottom.
  >
  > **Progress report #1** · Thinking · Step 4 · 14:30:10
  > Checking the report list order and scroll container so the oldest report stays at the top.
  > Elapsed 01:00 · Task changed; next report in about 1 minute
  >
  > **Progress report #2** · Working · Step 8 · 14:31:10
  > The reports now run top to bottom; I am adding checks for the jump interaction.
  > Elapsed 02:00 · Task unchanged; next report in about 2 minutes
  >
  > **Question 2** · Current · 1 report
  > Also make each jump-rail mark open the first report for that question.
  >
  > **Progress report #1** · Working · Step 11 · 14:33:10
  > Confirming that clicking a question opens its report #1 rather than the report at the bottom.
  > Elapsed 01:00 · Task changed; next report in about 1 minute

- **Reports up front**: The tab no longer has a separate title, explanation, privacy badge, ordering hint, or global record count. It opens directly to the live status and question-grouped report history; each question group still shows its own report count.
- **Report jump rail**: With two or more question groups, a slim vertical rail of tick marks appears at the left edge. Each mark represents one question and follows the same top-to-bottom order as its group. Click a mark, or focus it and press Enter or Space, to jump directly to that question's **first progress report (#1)**; while you read, the active mark follows the group in view. Hovering or focusing a mark previews its question and the first report's number, phase, time, and text excerpt. Long histories make the rail independently scrollable, with faded edges signalling more marks.
- **Top-to-bottom reading**: Opening the panel aligns it to the newest report at the bottom. After you scroll up or jump to an older question, new reports do not pull the viewport away. Return to the bottom and the view follows new reports again, keeping the latest content at the bottom.
- **Legacy history**: v1.3.2 and earlier did not store which question a report belonged to. After upgrading, those records are grouped under “Earlier history” by their original turn, with a note that the original question was not kept. They are never mixed into a new question's group.
- **Phases**: preparing, thinking, writing a response, executing, and reviewing results.
- **Localized interface**: labels follow DSH's active language (Chinese or English). Stored report text keeps the wording and language it was generated in.
- When the turn ends, the session stops, or the plugin is disabled, the live panel and countdown disappear; report history remains. A one-second display clock runs only while this tab is open, mounted, and the task is active.

## Native DSH Go surface

DSH Go does not load the browser UI in `client.js`. The plugin manifest (`dshGo` in `package.json`) and `go.js` expose native DSH Go surfaces backed by the same `progressHeartbeat` and `progressHeartbeatLog` projections. They do not create another history or call a model just because the UI is open:

- **Progress reports tab**: a native panel on the conversation details page. It starts with an introduction, live status, and page overview, followed by a native timeline of oldest-to-newest reports grouped by question. Every report body is shown in full, without the short-text limit used for list titles and subtitles. Six reports are shown per page, with **Older reports**, **Newer reports**, and **Back to newest** controls; each report has a **Copy** action, and **Copy latest report** copies the newest one. Empty, idle, legacy-history, and Chinese/English states are covered.
- **Host requirement**: the surface needs a compatible DSH Go native-plugin bridge that the App can reach over its HTTP routes. DSH Go draws the panel from the manifest's declarative views; plugin code still runs on the host. The plugin does not register a composer strip, so while work is running in DSH Go the reports entry point is the **Progress reports** tab on the conversation details page.

## Where the wording comes from

This is not a random status message and it does not paste raw reasoning into a card. The host combines:

1. **Durable progress** — recent user requests, todos, committed tool calls and results, the previous report, and pending tool calls.
2. **Live snippets** — current reasoning and response text from `agent/assistant-stream`. The host keeps only a bounded tail (about 8,000 characters) in memory while the turn is active and discards it when the turn ends or the plugin disposes.

When a report is due, the plugin makes an **independent auxiliary model call** using the session's current model route (no tools, and no message appended to the main conversation). The prompt asks for a plain-language explanation of two to five sentences — roughly 120–360 characters, at most 600 — and a short `task` label in a JSON object. Each report should let a reader who has not seen internal context understand it on its own. The model is guided through this chain, expressed as a coherent paragraph rather than a rigid heading-and-bullet template:

- the user's **goal and background**;
- **substantive progress completed so far** (omit naturally when there is none, and never present a plan as finished);
- **what is being thought through or worked on now**, and why it matters to the goal;
- when the evidence supports it, the **problem, limitation, or open question** and the **next step**; omit these rather than inventing a blocker or risk.

The model must translate shell commands and filenames into actions a user can understand instead of quoting reasoning. It must never invent success, results, or completion percentages, and must reuse the previous `task` label when the task is unchanged, changing it only when the actual sub-goal changes.

This version therefore **incurs additional model calls and token usage**. Calls happen only when a report falls due and use a bounded progress digest rather than re-sending the whole conversation. The resulting report is written only to this plugin's own record, not into the main dialogue.

## Cadence

- The first report falls due about **one minute** after work starts.
- Each auxiliary summary judges whether the task is the same as at the previous report:
  - **same** → the next interval grows to **two minutes**, and stays there while the task remains the same;
  - **changed** → the next interval returns to **one minute**.
- The rhythm follows the model's normalized task label, not a mechanical count of steps or tool calls. Consecutive reasoning, one long-running command, or one multi-step edit can all count as the same task; if the model judges that the direction or sub-goal genuinely changed, the pace returns to one minute.
- When the auxiliary model judges that the sub-goal changed, it restores the one-minute interval **from this report**; the label change itself does not trigger an immediate extra report. A new user instruction or todo update instead pulls a slowed countdown back to the boundary “last report + 1 minute”; if that boundary has already passed, the next timer opportunity is eligible to report.
- Publication time is the anchor, so a slow request never causes a burst of catch-up reports.
- If the auxiliary call fails or returns invalid output, it retries after 10 seconds, with at most two attempts. After a second failure it publishes a cautious generic status (such as “Thinking through the next step”) rather than claiming specific progress. A failed write keeps state for retry.
- Timers are owned by the DSH host, independent of whether a browser tab is visible; they are cleared on turn stop or plugin disposal.

## Installation and enabling

Install from the DSH community plugin market once this repository appears there. The market listing is submitted separately through the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog.

Before the listing is available, install directly from this repository:

1. In DSH, open **Plugin Manager → Add plugin**.
2. Enter the Git address `https://github.com/zlhehe/dsh-plugin-progress-heartbeat` (or the URL of the `progress-heartbeat.tgz` asset from a GitHub Release).
3. Install it and open a session if DSH asks you to.

No settings are required and there are no third-party runtime dependencies. If a running DSH does not pick up an installation or upgrade automatically, disable and re-enable the plugin or restart DSH.

For local development, the profile's `dsh.profile.bundles` must include `dsh-plugin-progress-heartbeat`; the included `cordis.patch.yml` inserts the host entry `progress-heartbeat`.

### Installing in DSH Go

With an Android local engine that permits plugin installation, open **Settings → Plugins → Installed → Import from device** in DSH Go and pick `progress-heartbeat-1.10.0.tgz`, generated from this package. Check its name and version before installing. If a package with the same name is already installed, uninstall the old version before importing. For another installation source, confirm that the installed version includes the `dshGo` contributions, then open **Progress reports** on the conversation details page.

Manifest, view, and simulated-host checks do not replace a real App test; native rendering still needs confirmation on DSH Go with a reachable bridge. When developing from source, manifest changes are re-read automatically, while changes to `go.js` need a DSH Go host engine restart.

## Implementation and privacy

- `index.js` is the host half: it registers the `progressHeartbeat` live-state projection and the `progressHeartbeatLog` history projection (latest 200 reports with question attribution), listens for session events and assistant stream frames, and appends a `plugin:progress-heartbeat/report` plugin record when a report is due.
- `lib.js` holds the side-effect-free projections, cadence/fallback policy, summary prompt, and parsers/validators.
- `client.js` is loaded by DSH's `window.__ModuleLoader__`. It adds the dedicated tab through the `conversation.view` extension point; it does not patch DSH source or need a build step.
- `go.js` is the native DSH Go adapter: inside `ctx.inject(['dshGo'])` it registers the `reports` panel, maps existing projections into a v2 timeline view and its data, and handles paging and copying. It adds no projections, report timers, or model calls.
- The plugin sends the **progress digest** needed for a report to the configured model provider and stores the short report plus task label in the session. It does not persist the full live reasoning buffer; how the rest of the conversation is stored remains governed by DSH's session policy. Consider your provider's data policy before sending project content.
- To distinguish questions in the separate tab, the history projection stores a preview of at most **240 characters** from each real user question and its attachment count. It never copies attachment contents or sends these previews to the main or auxiliary model. Only questions with retained reports plus the current question are kept; older ones are pruned with the 200-report history limit.

## Development and verification

```powershell
node --check index.js; node --check lib.js; node --check go.js; node --check client.js
node --test
```

Tests cover projection folding and validation, parsing/fallback of natural-language summaries, one-to-two-minute backoff for a stable task, return to one minute after a change, retries, plugin records, attribution to real user questions and bounded pruning, legacy fallback, and grouped rendering/localization of the independent view. Browser tests also cover the chronological timeline, one jump mark per question, jumping precisely to that question's first report, previews and the active marker, opening at the bottom and following new reports only while the reader stays at the bottom, the layout that omits the removed title/explanation/privacy badge/count hint and keeps only the report scrollport and jump rail, and the independent scrollport contract that leaves room for the composer. `test/dsh-go.test.js` uses the official DSH Go plugin SDK test host to check the manifest, bilingual native views, full report bodies in the v2 timeline, paging, copy effects, projection updates, clock refresh, and unsubscription. The manifest and views should also pass the SDK's `check.mjs --load` check.

See [docs/index.en.md](docs/index.en.md) for design notes and state shapes. 中文版：[README.md](README.md).
