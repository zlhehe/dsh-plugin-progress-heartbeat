/**
 * Browser half of Progress heartbeat.
 *
 * DSH loads this hand-authored artifact directly through window.__ModuleLoader__.
 * It contributes one conversation-view tab only: no Chat row, no composer dock,
 * no message injection, and no code path that sends a report to a model.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-progress-heartbeat',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'progressHeartbeat'
    const TICK_MS = 1_000
    const BASE_INTERVAL_MS = 60_000
    const REPEAT_INTERVAL_MS = 120_000
    const RAIL_SPACING_PX = 10
    const RAIL_INSET_PX = 6
    const RAIL_PREVIEW_ID = 'dsh-ph-rail-preview'

    const messages = {
      zh: {
        tabLabel: '进度汇报',
        title: '进度汇报',
        intro: '任务运行时，约每分钟整理一次当前思考或操作；任务没有变化时，间隔自动放慢到 2 分钟。',
        privacy: '独立面板 · 不进入对话与模型上下文',
        liveTitle: '任务进行中',
        nextLabel: '距下次汇报',
        soon: '正在整理本次汇报…',
        liveMeta: '第 {step} 步 · 已用时 {elapsed}',
        liveMetaPreparing: '准备中 · 已用时 {elapsed}',
        cadence60: '任务有变化 · 1 分钟节奏',
        cadence120: '任务未变 · 2 分钟节奏',
        logTitle: '汇报记录',
        reportCount: '{count} 条',
        oldestFirst: '从早到晚 · 最新汇报在最下方',
        requestLabel: '第 {number} 次提问',
        requestCurrent: '当前',
        legacyLabel: '较早的汇报 · 第 {turn} 轮',
        legacyPrompt: '旧版记录没有保存对应的提问原文',
        attachmentCount: '另附 {count} 个附件',
        attachmentOnly: '仅发送了 {count} 个附件',
        loading: '正在读取汇报记录…',
        emptyActiveTitle: '第一份汇报正在路上',
        emptyActiveNote: '任务开始约 1 分钟后，这里会出现第一份进度，不需要打断对话。',
        emptyIdleTitle: '还没有进度汇报',
        emptyIdleNote: '开始一个需要持续推进的任务后，插件会在约 1 分钟后把第一条进度放到这里。',
        reportTitle: '进度汇报 #{index}',
        railLabel: '汇报跳转栏',
        railJump: '跳转到{group}的第一条进度汇报，{phase}',
        railPreviewTitle: '{group} · 进度汇报 #{index}',
        railPreviewMeta: '{phase} · {time}',
        reportAria: '进度汇报 #{index}：{text} 已用时 {elapsed}。',
        meta: '第 {step} 步',
        metaPreparing: '准备中',
        elapsed: '已用时 {elapsed}',
        interval60: '任务变化后约 1 分钟再汇报',
        interval120: '任务未变，约 2 分钟后再汇报',
        'phase.starting': '准备开始',
        'phase.thinking': '正在思考',
        'phase.answering': '正在撰写',
        'phase.tool': '正在执行',
        'phase.reviewing': '正在整理',
      },
      en: {
        tabLabel: 'Progress',
        title: 'Progress reports',
        intro: 'While a task runs, get a short note about what is being thought through or done about once a minute. If the task stays the same, the interval eases to two minutes.',
        privacy: 'Separate panel · not added to chat or model context',
        liveTitle: 'Task in progress',
        nextLabel: 'Next report in',
        soon: 'Writing this report…',
        liveMeta: 'Step {step} · elapsed {elapsed}',
        liveMetaPreparing: 'Preparing · elapsed {elapsed}',
        cadence60: 'Task changed · 1-minute cadence',
        cadence120: 'Same task · 2-minute cadence',
        logTitle: 'Report history',
        reportCount: '{count} reports',
        oldestFirst: 'Oldest first · newest report at the bottom',
        requestLabel: 'Question {number}',
        requestCurrent: 'Current',
        legacyLabel: 'Earlier history · turn {turn}',
        legacyPrompt: 'Older records did not keep the original question',
        attachmentCount: 'plus {count} attachments',
        attachmentOnly: 'Sent {count} attachments only',
        loading: 'Loading reports…',
        emptyActiveTitle: 'The first report is on its way',
        emptyActiveNote: 'About a minute after the task starts, its first progress note will appear here without interrupting the conversation.',
        emptyIdleTitle: 'No progress reports yet',
        emptyIdleNote: 'Start a task that keeps running, and the first note will appear here after about a minute.',
        reportTitle: 'Progress report #{index}',
        railLabel: 'Report jump bar',
        railJump: 'Jump to the first progress report for {group}, {phase}',
        railPreviewTitle: '{group} · report #{index}',
        railPreviewMeta: '{phase} · {time}',
        reportAria: 'Progress report #{index}: {text} Elapsed {elapsed}.',
        meta: 'Step {step}',
        metaPreparing: 'Preparing',
        elapsed: 'Elapsed {elapsed}',
        interval60: 'About 1 minute until the next report after a task change',
        interval120: 'Task unchanged; about 2 minutes until the next report',
        'phase.starting': 'Getting started',
        'phase.thinking': 'Thinking',
        'phase.answering': 'Writing',
        'phase.tool': 'Working',
        'phase.reviewing': 'Reviewing',
      },
    }

    const css = `
.dsh-ph-view {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  box-sizing: border-box;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  background: transparent;
}
.dsh-ph-scroll {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
  box-sizing: border-box;
  /* ConversationRoot floats the composer over a view that opts into its own
     scrollport. Keep the last card clear of that live height. */
  padding: 26px 24px calc(var(--dsh-composer-height, 152px) + 16px) 62px;
}
.dsh-ph-inner {
  display: flex;
  flex-direction: column;
  gap: 18px;
  width: min(100%, 900px);
  margin: 0 auto;
  box-sizing: border-box;
}
.dsh-ph-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 24px;
}
.dsh-ph-head-main { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.dsh-ph-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 42px;
  height: 42px;
  margin-top: 1px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, var(--dsw-alias-border-l1));
  border-radius: 13px;
  color: var(--dsw-alias-brand-primary);
  background: linear-gradient(145deg,
    color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, var(--dsw-alias-bg-layer-1)),
    color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)));
  box-sizing: border-box;
}
.dsh-ph-mark svg { display: block; width: 22px; height: 22px; }
.dsh-ph-title {
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 22px;
  font-weight: 600;
  line-height: 28px;
  letter-spacing: .01em;
}
.dsh-ph-intro {
  max-width: 640px;
  margin: 4px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 21px;
}
.dsh-ph-privacy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  max-width: 100%;
  margin-top: 4px;
  padding: 5px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  color: var(--dsw-alias-label-tertiary);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 78%, transparent);
  font-size: 12px;
  line-height: 18px;
  box-sizing: border-box;
}
.dsh-ph-privacy svg { display: block; flex: 0 0 auto; width: 12px; height: 12px; }
.dsh-ph-live {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px 24px;
  padding: 15px 18px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 25%, var(--dsw-alias-border-l1));
  border-radius: 14px;
  background: linear-gradient(110deg,
    color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1)),
    color-mix(in srgb, var(--dsw-alias-bg-layer-1) 96%, transparent) 74%);
  box-sizing: border-box;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-caption) 7%, transparent);
}
.dsh-ph-live-main { display: flex; align-items: flex-start; flex: 1 1 360px; gap: 12px; min-width: 0; }
.dsh-ph-pulse {
  position: relative;
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  margin: 7px 3px 0;
  border-radius: 50%;
  background: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent);
}
.dsh-ph-pulse::after {
  content: "";
  position: absolute;
  inset: -3px;
  border: 1px solid var(--dsw-alias-brand-primary);
  border-radius: 50%;
  animation: dsh-ph-pulse 2.4s ease-out infinite;
}
@keyframes dsh-ph-pulse {
  0% { transform: scale(.75); opacity: .6; }
  72%, 100% { transform: scale(1.9); opacity: 0; }
}
.dsh-ph-live-copy { min-width: 0; }
.dsh-ph-live-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 8px;
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-content-font-size-primary, 14px);
  font-weight: 600;
  line-height: 21px;
}
.dsh-ph-live-phase { color: var(--dsw-alias-brand-primary); font-weight: 500; }
.dsh-ph-livedot { color: var(--dsw-alias-label-caption); opacity: .6; }
.dsh-ph-live-meta {
  margin: 3px 0 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 19px;
  font-variant-numeric: tabular-nums;
}
.dsh-ph-live-request {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 1px 7px;
  margin: 3px 0 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 19px;
  overflow-wrap: anywhere;
}
.dsh-ph-live-request-label { flex: 0 0 auto; color: var(--dsw-alias-brand-primary); font-weight: 500; }
.dsh-ph-live-request .dsh-ph-current-tag { align-self: center; }
.dsh-ph-live-request-text { min-width: 0; }
.dsh-ph-count { flex: 0 0 auto; text-align: right; }
.dsh-ph-count-label { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dsh-ph-count-value {
  margin-top: 1px;
  color: var(--dsw-alias-label-primary);
  font-size: 21px;
  font-weight: 600;
  line-height: 27px;
  font-variant-numeric: tabular-nums;
  letter-spacing: .02em;
}
.dsh-ph-count-value.dsh-ph-soon { color: var(--dsw-alias-brand-primary); font-size: 15px; font-weight: 500; line-height: 27px; }
.dsh-ph-cadence { margin-top: 1px; color: var(--dsw-alias-label-caption); font-size: 12px; line-height: 18px; }
.dsh-ph-log { min-width: 0; }
.dsh-ph-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 14px;
  margin: 1px 2px 12px;
}
.dsh-ph-section-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin: 0; }
.dsh-ph-section-title h3 { margin: 0; color: var(--dsw-alias-label-primary); font-size: 15px; font-weight: 600; line-height: 24px; }
.dsh-ph-report-count { color: var(--dsw-alias-label-tertiary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dsh-ph-order { color: var(--dsw-alias-label-caption); font-size: 12px; }
.dsh-ph-groups { display: flex; flex-direction: column; gap: 22px; min-width: 0; }
.dsh-ph-group { min-width: 0; }
.dsh-ph-group + .dsh-ph-group {
  padding-top: 20px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 78%, transparent);
}
.dsh-ph-group-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 8px;
  margin: 0 2px 7px;
}
.dsh-ph-request-label {
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  font-weight: 600;
  line-height: 22px;
}
.dsh-ph-group[data-current="true"] .dsh-ph-request-label { color: var(--dsw-alias-brand-primary); }
.dsh-ph-current-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 999px;
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
  font-size: 11px;
  font-weight: 500;
  line-height: 18px;
}
.dsh-ph-group-count {
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 19px;
  font-variant-numeric: tabular-nums;
}
.dsh-ph-request-prompt {
  margin: 0 0 12px;
  padding: 7px 11px 7px 12px;
  border-left: 3px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 48%, var(--dsw-alias-border-l1));
  border-radius: 0 8px 8px 0;
  color: var(--dsw-alias-label-secondary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1));
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-word;
  user-select: text;
}
.dsh-ph-group[data-current="true"] .dsh-ph-request-prompt {
  border-left-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}
.dsh-ph-list { position: relative; display: flex; flex-direction: column; gap: 12px; margin: 0; padding: 0; list-style: none; }
.dsh-ph-list::before {
  content: "";
  position: absolute;
  top: 30px;
  bottom: 30px;
  left: 16px;
  width: 1px;
  background: color-mix(in srgb, var(--dsw-alias-border-l1) 82%, transparent);
  pointer-events: none;
}
.dsh-ph-item {
  position: relative;
  display: grid;
  grid-template-columns: 33px minmax(0, 1fr);
  column-gap: 12px;
  box-sizing: border-box;
  min-width: 0;
}
.dsh-ph-node {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 33px;
  height: 33px;
  margin-top: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 19%, var(--dsw-alias-border-l1));
  border-radius: 10px;
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1));
  box-sizing: border-box;
}
.dsh-ph-node svg { display: block; width: 17px; height: 17px; }
.dsh-ph-card {
  min-width: 0;
  padding: 12px 15px 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 13px;
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 95%, var(--dsw-alias-brand-primary));
  box-sizing: border-box;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-label-caption) 6%, transparent);
  transition: border-color .18s ease, box-shadow .18s ease;
}
.dsh-ph-card:hover {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-border-l1));
  box-shadow: 0 3px 10px color-mix(in srgb, var(--dsw-alias-label-caption) 8%, transparent);
}
.dsh-ph-card-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 8px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 19px;
  font-variant-numeric: tabular-nums;
}
.dsh-ph-card-title { color: var(--dsw-alias-label-secondary); font-weight: 600; letter-spacing: .015em; }
.dsh-ph-tag {
  padding: 0 7px;
  border-radius: 999px;
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent);
  font-weight: 500;
  line-height: 19px;
}
.dsh-ph-card-place { color: var(--dsw-alias-label-tertiary); }
.dsh-ph-card-time { margin-left: auto; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }
.dsh-ph-card-text {
  margin: 6px 0 0;
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-content-font-size-primary, 14px);
  font-weight: 400;
  line-height: 1.68;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  user-select: text;
}
.dsh-ph-card-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 1px 7px;
  margin-top: 7px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 19px;
  font-variant-numeric: tabular-nums;
}
.dsh-ph-card-pace { color: var(--dsw-alias-label-caption); }
.dsh-ph-sep { opacity: .55; }
.dsh-ph-rail {
  position: absolute;
  top: 50%;
  left: 12px;
  z-index: 12;
  width: 28px;
  max-height: min(calc(100% - 64px), 420px);
  transform: translateY(-50%);
  pointer-events: auto;
}
.dsh-ph-rail-scroller {
  position: relative;
  max-height: inherit;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
}
.dsh-ph-rail-scroller::-webkit-scrollbar { display: none; }
.dsh-ph-rail-fade-top {
  mask-image: linear-gradient(to bottom, transparent 0, #000 24px, #000 100%);
}
.dsh-ph-rail-fade-bottom {
  mask-image: linear-gradient(to bottom, #000 0, #000 calc(100% - 24px), transparent 100%);
}
.dsh-ph-rail-fade-top.dsh-ph-rail-fade-bottom {
  mask-image: linear-gradient(to bottom, transparent 0, #000 24px, #000 calc(100% - 24px), transparent 100%);
}
.dsh-ph-rail-marks { position: relative; }
.dsh-ph-rail-mark {
  position: absolute;
  left: 0;
  right: 0;
  height: 10px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  cursor: pointer;
}
.dsh-ph-rail-mark::before {
  position: absolute;
  top: 50%;
  left: 0;
  width: 20px;
  height: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-border-l4, var(--dsw-alias-border-l1));
  content: "";
  transform: translateY(-50%) scaleX(.6);
  transform-origin: left center;
  transition: transform .14s ease, background-color .14s ease;
}
.dsh-ph-rail-mark[data-preview="true"]::before {
  transform: translateY(-50%) scaleX(.9);
  background: var(--dsw-alias-label-tertiary);
}
.dsh-ph-rail-mark[data-active="true"]::before {
  transform: translateY(-50%) scaleX(1);
  background: var(--dsw-alias-label-primary);
}
.dsh-ph-rail-mark:focus-visible { outline: none; }
.dsh-ph-rail-mark:focus-visible::before {
  transform: translateY(-50%) scaleX(1);
  background: var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
}
.dsh-ph-rail-mark:focus-visible::after {
  position: absolute;
  inset: 0 auto 0 0;
  width: 20px;
  border-radius: inherit;
  outline: 1px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary));
  outline-offset: -1px;
  content: "";
}
.dsh-ph-rail-preview {
  position: absolute;
  top: var(--dsh-ph-preview-center, 0px);
  left: calc(100% + 10px);
  z-index: 3;
  box-sizing: border-box;
  width: min(320px, calc(100vw - 64px));
  max-height: 116px;
  overflow: hidden;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l1) 82%, transparent);
  border-radius: 12px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, .16));
  pointer-events: none;
  transform: translateY(-50%);
  animation: dsh-ph-rail-preview-enter .12s ease-out;
}
.dsh-ph-rail-preview-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.dsh-ph-rail-preview-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 600;
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-ph-rail-preview-meta {
  flex: 0 0 auto;
  color: var(--dsw-alias-label-caption);
  font-size: 11px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-ph-rail-preview-text {
  display: -webkit-box;
  margin: 2px 0 0;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 19px;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
@keyframes dsh-ph-rail-preview-enter {
  from { opacity: 0; transform: translate(-4px, -50%); }
  to { opacity: 1; transform: translate(0, -50%); }
}
.dsh-ph-empty, .dsh-ph-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  box-sizing: border-box;
  width: 100%;
  min-height: 176px;
  padding: 28px 24px;
  border: 1px dashed color-mix(in srgb, var(--dsw-alias-border-l1) 90%, var(--dsw-alias-brand-primary));
  border-radius: 14px;
  text-align: center;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 55%, transparent);
}
.dsh-ph-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  margin-bottom: 4px;
  border-radius: 12px;
  color: var(--dsw-alias-label-tertiary);
  background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 9%, transparent);
}
.dsh-ph-empty-icon svg { display: block; width: 20px; height: 20px; }
.dsh-ph-empty-title { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 14px; font-weight: 500; line-height: 22px; }
.dsh-ph-empty-note { max-width: 460px; margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 20px; }
.dsh-ph-loading { min-height: 110px; color: var(--dsw-alias-label-tertiary); font-size: 13px; }
@media (max-width: 640px) {
  .dsh-ph-scroll { padding: 18px 14px calc(var(--dsh-composer-height, 152px) + 16px) 46px; }
  .dsh-ph-rail { left: 8px; }
  .dsh-ph-title { font-size: 20px; }
  .dsh-ph-live { padding: 13px 14px; }
  .dsh-ph-count { text-align: left; }
  .dsh-ph-list::before { left: 15px; }
  .dsh-ph-item { grid-template-columns: 31px minmax(0, 1fr); column-gap: 9px; }
  .dsh-ph-node { width: 31px; height: 31px; border-radius: 9px; }
  .dsh-ph-card { padding: 11px 12px 10px; }
  .dsh-ph-card-time { width: 100%; margin-left: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-ph-pulse::after { animation: none; inset: 0; opacity: .45; transform: none; }
  .dsh-ph-card { transition: none; }
  .dsh-ph-rail-mark::before, .dsh-ph-rail-preview { transition: none; animation: none; }
}
`

    /** Compact mm:ss, or h:mm:ss once a task has run for an hour. */
    function formatElapsed(milliseconds) {
      const totalSeconds = Math.floor(Math.max(0, Number.isFinite(milliseconds) ? milliseconds : 0) / 1000)
      const hours = Math.floor(totalSeconds / 3600)
      const minutes = Math.floor((totalSeconds % 3600) / 60)
      const seconds = totalSeconds % 60
      const mm = String(minutes).padStart(2, '0')
      const ss = String(seconds).padStart(2, '0')
      return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
    }

    function formatClock(at) {
      const date = new Date(at)
      if (!Number.isFinite(date.getTime())) return ''
      return [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':')
    }

    function prefersReducedMotion() {
      return typeof globalThis.matchMedia === 'function'
        && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
    }

    function isReport(report) {
      return report !== null
        && typeof report === 'object'
        && typeof report.id === 'string'
        && typeof report.text === 'string'
        && report.text.trim().length > 0
        && Number.isSafeInteger(report.turn)
        && Number.isSafeInteger(report.index)
        && Number.isFinite(report.at)
        && Number.isFinite(report.elapsedMs)
        && (report.step === null || Number.isSafeInteger(report.step))
        && (report.intervalMs === BASE_INTERVAL_MS || report.intervalMs === REPEAT_INTERVAL_MS)
        && (report.requestId === undefined || report.requestId === null
          || (Number.isSafeInteger(report.requestId) && report.requestId > 0))
    }

    function isQuestion(question) {
      return question !== null
        && typeof question === 'object'
        && Number.isSafeInteger(question.id)
        && question.id > 0
        && typeof question.text === 'string'
        && typeof question.truncated === 'boolean'
        && Number.isSafeInteger(question.attachments)
        && question.attachments >= 0
        && (question.text.trim().length > 0 || question.attachments > 0)
    }

    /** A bounded prompt excerpt is only a label; it never feeds the reporter. */
    function questionPreview(question, t) {
      const text = question.text + (question.truncated ? '…' : '')
      if (question.attachments <= 0) return text
      return text.length > 0
        ? `${text} ${t('attachmentCount', { count: question.attachments })}`
        : t('attachmentOnly', { count: question.attachments })
    }

    /**
     * Reports belong to the real user question that preceded them, even when a
     * goal continuation spans turns or steering adds a question mid-turn.
     * Older unattributed records fall back to their original turn grouping.
     */
    function groupReports(reports, questions) {
      const byId = new Map()
      for (const question of questions) {
        if (!byId.has(question.id)) byId.set(question.id, question)
      }
      const grouped = new Map()
      let order = 0
      for (const report of reports) {
        const question = report.requestId === undefined || report.requestId === null
          ? null
          : byId.get(report.requestId) ?? null
        const key = question ? `question:${question.id}` : `legacy-turn:${report.turn}`
        let group = grouped.get(key)
        if (!group) {
          group = { key, question: question ?? null, turn: report.turn, reports: [], order: order++ }
          grouped.set(key, group)
        }
        group.reports.push(report)
      }
      // Stored reports arrive in publication order. Keep both the question
      // groups and the reports inside each group in that same order so the
      // newest report sits at the bottom, just like the conversation.
      const groups = Array.from(grouped.values())
      const firstAt = (group) => group.reports[0].at
      groups.sort((left, right) => firstAt(left) - firstAt(right) || left.order - right.order)
      for (const group of groups) {
        group.reports = group.reports.map((report, index) => ({ report, ordinal: index + 1 }))
      }
      return groups
    }

    const phaseIcons = {
      starting: [['path', { d: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3zM19 16l.7 1.8 1.8.7-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7L19 16z' }]],
      thinking: [['path', { d: 'M9 18h6M10 21h4M8.4 15.2a5.5 5.5 0 1 1 7.2 0c-.8.7-1.2 1.4-1.2 2.3H9.6c0-.9-.4-1.6-1.2-2.3z' }]],
      answering: [['path', { d: 'M4 20l4.2-1 10.4-10.4a1.5 1.5 0 0 0 0-2.1l-.9-.9a1.5 1.5 0 0 0-2.1 0L5.2 16 4 20zM13.8 7.4l2.8 2.8' }]],
      tool: [['path', { d: 'M5 7l4 4-4 4M11 17h7' }], ['rect', { x: '2.5', y: '4', width: '19', height: '16', rx: '3' }]],
      reviewing: [['path', { d: 'M7 4h10a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM8 9h6M8 13h6M8 17h4' }]],
    }

    function Icon({ shapes }) {
      return h(
        'svg',
        { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.7', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        shapes.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })),
      )
    }

    function PhaseGlyph({ phase }) {
      return h(Icon, { shapes: phaseIcons[phase] ?? phaseIcons.starting })
    }

    const reportMark = [
      ['path', { d: 'M5 5.5A2.5 2.5 0 0 1 7.5 3h9A2.5 2.5 0 0 1 19 5.5v7A2.5 2.5 0 0 1 16.5 15H12l-4 3v-3H7.5A2.5 2.5 0 0 1 5 12.5v-7z' }],
      ['path', { d: 'M8.5 7.5h7M8.5 11h4.5' }],
    ]
    const lockMark = [
      ['rect', { x: '5', y: '10', width: '14', height: '10', rx: '2.5' }],
      ['path', { d: 'M8 10V7.5a4 4 0 0 1 8 0V10M12 14v2' }],
    ]
    const emptyMark = [
      ['circle', { cx: '12', cy: '12', r: '8.5' }],
      ['path', { d: 'M12 7.5v5l3 1.7' }],
    ]

    /**
     * One report is immutable: its wording, phase, cadence, and elapsed time
     * all come from the stored record. Live countdown state never rewrites it.
     */
    function ReportCard({ report, ordinal, anchorKey, registerCard, t }) {
      const phase = phaseIcons[report.phase] ? report.phase : 'starting'
      const elapsed = formatElapsed(report.elapsedMs)
      const meta = report.step === null
        ? t('metaPreparing')
        : t('meta', { step: report.step })
      const pace = report.intervalMs === REPEAT_INTERVAL_MS ? t('interval120') : t('interval60')
      const aria = t('reportAria', { index: ordinal, text: report.text, elapsed })
      return h(
        'li',
        {
          ref: (element) => registerCard(anchorKey, element),
          className: 'dsh-ph-item',
          'data-dsh-progress-report': '',
          'data-dsh-progress-anchor': anchorKey,
          'data-phase': phase,
          'data-interval-ms': report.intervalMs,
          'data-dsh-progress-number': ordinal,
        },
        h('span', { className: 'dsh-ph-node', 'aria-hidden': 'true' }, h(PhaseGlyph, { phase })),
        h(
          'article',
          { className: 'dsh-ph-card', 'aria-label': aria, title: aria },
          h(
            'div',
            { className: 'dsh-ph-card-head' },
            h('span', { className: 'dsh-ph-card-title' }, t('reportTitle', { index: ordinal })),
            h('span', { className: 'dsh-ph-tag' }, t(`phase.${phase}`)),
            h('span', { className: 'dsh-ph-card-place' }, meta),
            h('time', { className: 'dsh-ph-card-time', dateTime: new Date(report.at).toISOString() }, formatClock(report.at)),
          ),
          h('p', { className: 'dsh-ph-card-text' }, report.text),
          h(
            'div',
            { className: 'dsh-ph-card-foot' },
            h('span', null, t('elapsed', { elapsed })),
            h('span', { className: 'dsh-ph-sep', 'aria-hidden': 'true' }, '·'),
            h('span', { className: 'dsh-ph-card-pace' }, pace),
          ),
        ),
      )
    }
    ReportCard.displayName = 'ProgressReportCard'

    /** One user question and its reports in chronological order, #1 at the top. */
    function ReportGroup({ group, current, registerCard, t }) {
      const question = group.question
      const label = question ? t('requestLabel', { number: question.id }) : t('legacyLabel', { turn: group.turn })
      const preview = question ? questionPreview(question, t) : t('legacyPrompt')
      const titleId = `dsh-ph-question-${question ? question.id : `turn-${group.turn}`}`
      return h(
        'section',
        {
          className: 'dsh-ph-group',
          'data-dsh-progress-group': '',
          'data-dsh-progress-request': question ? question.id : `turn-${group.turn}`,
          'data-current': current ? 'true' : undefined,
          'aria-labelledby': titleId,
        },
        h(
          'div',
          { className: 'dsh-ph-group-head' },
          h('span', { className: 'dsh-ph-request-label', id: titleId }, label),
          current ? h('span', { className: 'dsh-ph-current-tag', 'data-dsh-progress-current': '' }, t('requestCurrent')) : null,
          h('span', { className: 'dsh-ph-group-count', 'data-dsh-progress-group-count': '' }, t('reportCount', { count: group.reports.length })),
        ),
        h('p', { className: 'dsh-ph-request-prompt', 'data-dsh-progress-prompt': '', title: preview }, preview),
        h(
          'ol',
          { className: 'dsh-ph-list' },
          group.reports.map(({ report, ordinal }) => h(ReportCard, {
            key: report.id,
            report,
            ordinal,
            anchorKey: `${group.key}:${report.id}`,
            registerCard,
            t,
          })),
        ),
      )
    }
    ReportGroup.displayName = 'ProgressReportGroup'

    /**
     * The conversation-view tab. A one-second clock exists only while a task is
     * active and this mounted view is visible; it never calls a model or writes.
     */
    function ProgressReportView({ useProjection, useSession, t }) {
      const running = useSession((session) => session.running) === true
      const live = useProjection('progressHeartbeat')
      const log = useProjection('progressHeartbeatLog')
      const active = running && live?.active === true
      const [now, setNow] = React.useState(() => Date.now())

      React.useEffect(() => {
        setNow(Date.now())
        if (!active) return undefined
        const timer = globalThis.setInterval(() => setNow(Date.now()), TICK_MS)
        return () => globalThis.clearInterval(timer)
      }, [active])

      const reports = Array.isArray(log?.reports) ? log.reports.filter(isReport) : []
      const questions = Array.isArray(log?.questions)
        ? log.questions.filter(isQuestion).slice().sort((left, right) => left.id - right.id)
        : []
      const groups = groupReports(reports, questions)
      const currentQuestion = questions[questions.length - 1] ?? null
      const loading = log === undefined || log === null
      const style = h('style', { key: 'style', 'data-dsh-progress-heartbeat-style': '' }, css)

      // One rail mark per question, like the conversation's turn navigator.
      // It targets that question's first report even though the whole group
      // may contain many reports below it.
      const marks = groups.map((group) => {
        const first = group.reports[0]
        const groupLabel = group.question
          ? t('requestLabel', { number: group.question.id })
          : t('legacyLabel', { turn: group.turn })
        return {
          key: group.key,
          anchorKey: `${group.key}:${first.report.id}`,
          report: first.report,
          ordinal: first.ordinal,
          groupLabel,
          count: group.reports.length,
        }
      })
      // Counts and anchors are part of the signature so appending a report or
      // pruning the first one re-synchronizes the view and the active group.
      const marksSignature = marks
        .map((mark) => `${mark.key}:${mark.anchorKey}:${mark.count}`)
        .join('|')
      const [activeGroupId, setActiveGroupId] = React.useState(null)
      const [previewGroupId, setPreviewGroupId] = React.useState(null)
      const [railScrollTop, setRailScrollTop] = React.useState(0)
      const [railViewportHeight, setRailViewportHeight] = React.useState(0)
      const scrollRef = React.useRef(null)
      const railRef = React.useRef(null)
      const navigationRef = React.useRef(null)
      const followTailRef = React.useRef(true)
      const positionedRef = React.useRef(false)
      const cardRefs = React.useRef(new Map())
      const markRefs = React.useRef(new Map())
      const firstMarkId = marks[0]?.key ?? null
      const activeMarkId = marks.some((mark) => mark.key === activeGroupId)
        ? activeGroupId
        : firstMarkId
      const previewIndex = previewGroupId === null
        ? -1
        : marks.findIndex((mark) => mark.key === previewGroupId)
      const previewMark = previewIndex >= 0 ? marks[previewIndex] : null
      const railContentHeight = marks.length * RAIL_SPACING_PX + RAIL_INSET_PX * 2
      let previewCenter = 0
      if (previewMark !== null) {
        previewCenter = RAIL_INSET_PX + previewIndex * RAIL_SPACING_PX + RAIL_SPACING_PX / 2 - railScrollTop
        if (railViewportHeight > 0) {
          previewCenter = Math.max(18, Math.min(previewCenter, Math.max(18, railViewportHeight - 18)))
        }
      }

      function registerCard(key, element) {
        if (element === null || element === undefined) cardRefs.current.delete(key)
        else cardRefs.current.set(key, element)
      }

      // Only the inner element is a scroll container. After a hot reload React
      // can keep this outer node and its old scrollTop, which would shift both
      // the report list and the absolutely positioned rail out of the viewport.
      function resetRootScroll(element) {
        if (element && element.scrollTop !== 0) element.scrollTop = 0
      }

      /**
       * Pick the latest question group whose first report crossed the reading
       * band. A recent jump keeps its selected group while the transcript
       * scrolls. Also remember whether the reader is following the newest end.
       */
      function syncActiveFromViewport() {
        const scroller = scrollRef.current
        const first = marks[0]?.key ?? null
        if (!scroller || typeof scroller.getBoundingClientRect !== 'function') {
          setActiveGroupId((current) => current === first ? current : first)
          return
        }
        const scrollerTop = scroller.getBoundingClientRect().top
        const viewportHeight = Number.isFinite(scroller.clientHeight) ? scroller.clientHeight : 0
        const threshold = scrollerTop + Math.min(140, Math.max(0, viewportHeight * 0.3))
        const pending = navigationRef.current
        if (pending !== null) {
          const target = cardRefs.current.get(pending.anchorKey)
          const rect = target && typeof target.getBoundingClientRect === 'function'
            ? target.getBoundingClientRect()
            : null
          const reached = rect !== null && rect.top <= threshold && rect.bottom > scrollerTop
          if (!reached && Date.now() < pending.until) return
          navigationRef.current = null
        }
        const hasMetrics = Number.isFinite(scroller.scrollHeight) && Number.isFinite(scroller.scrollTop)
        const bottomDistance = hasMetrics ? scroller.scrollHeight - scroller.scrollTop - viewportHeight : NaN
        const atBottom = hasMetrics && bottomDistance <= 2
        if (hasMetrics) followTailRef.current = bottomDistance <= 24
        let next = first
        for (const mark of marks) {
          const element = cardRefs.current.get(mark.anchorKey)
          if (!element || typeof element.getBoundingClientRect !== 'function') continue
          if (element.getBoundingClientRect().top <= threshold) next = mark.key
          else break
        }
        if (atBottom) next = marks[marks.length - 1]?.key ?? next
        setActiveGroupId((current) => current === next ? current : next)
      }

      function jumpToGroup(key) {
        const mark = marks.find((candidate) => candidate.key === key)
        const scroller = scrollRef.current
        const anchor = mark ? cardRefs.current.get(mark.anchorKey) : null
        setActiveGroupId(key)
        followTailRef.current = false
        if (!mark || !scroller || !anchor
          || typeof scroller.getBoundingClientRect !== 'function'
          || typeof anchor.getBoundingClientRect !== 'function') return
        const targetTop = Math.max(0,
          scroller.scrollTop + anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 18)
        const willMove = Math.abs(targetTop - scroller.scrollTop) > 1
        navigationRef.current = willMove
          ? { key, anchorKey: mark.anchorKey, until: Date.now() + 2_500 }
          : null
        const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
        if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: targetTop, behavior })
        else scroller.scrollTop = targetTop
      }

      // Start at the newest end like the conversation. Once the reader has
      // scrolled up, new reports must not pull the view away from old history.
      // Every report count is in the signature, so an appended report in the
      // same question also reaches this effect.
      React.useEffect(() => {
        if (marks.length === 0) {
          positionedRef.current = false
          followTailRef.current = true
          return
        }
        const scroller = scrollRef.current
        if (scroller && Number.isFinite(scroller.scrollHeight)) {
          if (!positionedRef.current) {
            positionedRef.current = true
            followTailRef.current = true
          }
          if (followTailRef.current) scroller.scrollTop = scroller.scrollHeight
        }
        syncActiveFromViewport()
      }, [marksSignature])

      // Keep the active mark visible when a long report history overflows the rail.
      React.useEffect(() => {
        const rail = railRef.current
        const activeMark = activeMarkId === null ? null : markRefs.current.get(activeMarkId)
        if (!rail || !activeMark || rail.scrollHeight <= rail.clientHeight) return
        if (typeof rail.getBoundingClientRect !== 'function'
          || typeof activeMark.getBoundingClientRect !== 'function') return
        const railRect = rail.getBoundingClientRect()
        const markRect = activeMark.getBoundingClientRect()
        const top = markRect.top - railRect.top + rail.scrollTop
        const bottom = top + markRect.height
        const padding = 24
        let target = null
        if (top < rail.scrollTop + padding) target = Math.max(0, top - padding)
        else if (bottom > rail.scrollTop + rail.clientHeight - padding) target = bottom - rail.clientHeight + padding
        if (target === null) return
        if (typeof rail.scrollTo === 'function') rail.scrollTo({ top: target, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        else rail.scrollTop = target
      }, [activeMarkId, marks.length])

      // Measure the fade band after the rail mounts or the report set changes.
      React.useEffect(() => {
        const rail = railRef.current
        if (!rail) {
          setRailScrollTop(0)
          setRailViewportHeight(0)
          return
        }
        const top = rail.scrollTop
        const height = rail.clientHeight
        setRailScrollTop((current) => current === top ? current : top)
        setRailViewportHeight((current) => current === height ? current : height)
      }, [marksSignature])

      let livePanel = null
      if (active) {
        const elapsed = formatElapsed(now - live.startedAt)
        const seconds = Math.max(0, Math.ceil((live.nextReportAt - now) / 1000))
        const soon = seconds <= 0
        const countdown = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
        const phase = phaseIcons[live.phase] ? live.phase : 'starting'
        const meta = Number.isSafeInteger(live.step)
          ? t('liveMeta', { step: live.step, elapsed })
          : t('liveMetaPreparing', { elapsed })
        const promptPreview = currentQuestion ? questionPreview(currentQuestion, t) : null
        livePanel = h(
          'section',
          { className: 'dsh-ph-live', 'data-dsh-progress-live': '', 'data-phase': phase, 'aria-label': t('liveTitle') },
          h(
            'div',
            { className: 'dsh-ph-live-main' },
            h('span', { className: 'dsh-ph-pulse', 'aria-hidden': 'true' }),
            h(
              'div',
              { className: 'dsh-ph-live-copy' },
              h(
                'p',
                { className: 'dsh-ph-live-title' },
                h('span', null, t('liveTitle')),
                h('span', { className: 'dsh-ph-livedot', 'aria-hidden': 'true' }, '·'),
                h('span', { className: 'dsh-ph-live-phase' }, t(`phase.${phase}`)),
              ),
              h('p', { className: 'dsh-ph-live-meta' }, meta),
              currentQuestion ? h(
                'p',
                { className: 'dsh-ph-live-request', 'data-dsh-progress-live-prompt': '', title: promptPreview },
                h('span', { className: 'dsh-ph-live-request-label' }, t('requestLabel', { number: currentQuestion.id })),
                h('span', { className: 'dsh-ph-current-tag' }, t('requestCurrent')),
                h('span', { className: 'dsh-ph-live-request-text' }, promptPreview),
              ) : null,
            ),
          ),
          h(
            'div',
            { className: 'dsh-ph-count' },
            h('div', { className: 'dsh-ph-count-label' }, t('nextLabel')),
            h('div', { className: `dsh-ph-count-value${soon ? ' dsh-ph-soon' : ''}`, 'data-dsh-progress-countdown': '' }, soon ? t('soon') : countdown),
            h('div', { className: 'dsh-ph-cadence' }, live.intervalMs === REPEAT_INTERVAL_MS ? t('cadence120') : t('cadence60')),
          ),
        )
      }

      let content
      if (loading) {
        content = h('div', { className: 'dsh-ph-loading', role: 'status' }, t('loading'))
      } else if (reports.length === 0) {
        content = h(
          'div',
          { className: 'dsh-ph-empty', 'data-dsh-progress-empty': '' },
          h('span', { className: 'dsh-ph-empty-icon', 'aria-hidden': 'true' }, h(Icon, { shapes: emptyMark })),
          h('p', { className: 'dsh-ph-empty-title' }, t(active ? 'emptyActiveTitle' : 'emptyIdleTitle')),
          h('p', { className: 'dsh-ph-empty-note' }, t(active ? 'emptyActiveNote' : 'emptyIdleNote')),
        )
      } else {
        content = h(
          'div',
          { className: 'dsh-ph-groups', 'data-dsh-progress-log': '', 'data-count': reports.length },
          groups.map((group) => h(ReportGroup, {
            key: group.key,
            group,
            current: active && group.question !== null && group.question.id === currentQuestion?.id,
            registerCard,
            t,
          })),
        )
      }

      let rail = null
      if (marks.length >= 2) {
        const previewPhase = previewMark === null
          ? null
          : (phaseIcons[previewMark.report.phase] ? previewMark.report.phase : 'starting')
        rail = h(
          'nav',
          {
            className: 'dsh-ph-rail',
            'data-dsh-progress-rail': '',
            'aria-label': t('railLabel'),
            onPointerLeave: () => setPreviewGroupId(null),
          },
          h(
            'div',
            {
              ref: railRef,
              className: `dsh-ph-rail-scroller${
                railScrollTop > 1 ? ' dsh-ph-rail-fade-top' : ''
              }${
                railViewportHeight > 0 && railScrollTop + railViewportHeight < railContentHeight - 1
                  ? ' dsh-ph-rail-fade-bottom'
                  : ''
              }`,
              'data-dsh-progress-rail-scroll': '',
              onScroll: (event) => {
                const target = event.currentTarget
                setRailScrollTop(target.scrollTop)
                setRailViewportHeight(target.clientHeight)
              },
            },
            h(
              'div',
              { className: 'dsh-ph-rail-marks', style: { height: `${marks.length * RAIL_SPACING_PX}px` } },
              marks.map((mark, index) => {
                const phase = phaseIcons[mark.report.phase] ? mark.report.phase : 'starting'
                const previewed = mark.key === previewGroupId
                return h('button', {
                  key: mark.key,
                  ref: (element) => {
                    if (element === null || element === undefined) markRefs.current.delete(mark.key)
                    else markRefs.current.set(mark.key, element)
                  },
                  type: 'button',
                  className: 'dsh-ph-rail-mark',
                  style: { top: `${index * RAIL_SPACING_PX}px` },
                  'aria-label': t('railJump', {
                    group: mark.groupLabel,
                    phase: t(`phase.${phase}`),
                  }),
                  'aria-current': mark.key === activeMarkId ? 'true' : undefined,
                  'aria-describedby': previewed ? RAIL_PREVIEW_ID : undefined,
                  'data-dsh-progress-jump': mark.key,
                  'data-active': mark.key === activeMarkId ? 'true' : undefined,
                  'data-dsh-progress-jump-active': mark.key === activeMarkId ? 'true' : undefined,
                  'data-preview': previewed ? 'true' : undefined,
                  onClick: () => jumpToGroup(mark.key),
                  onPointerEnter: () => setPreviewGroupId(mark.key),
                  onFocus: () => setPreviewGroupId(mark.key),
                  onBlur: () => setPreviewGroupId((current) => current === mark.key ? null : current),
                })
              }),
            ),
          ),
          previewMark === null ? null : h(
            'div',
            {
              id: RAIL_PREVIEW_ID,
              role: 'tooltip',
              className: 'dsh-ph-rail-preview',
              'data-dsh-progress-rail-preview': '',
              'data-dsh-progress-rail-preview-for': previewMark.key,
              style: { '--dsh-ph-preview-center': `${previewCenter}px` },
            },
            h(
              'div',
              { className: 'dsh-ph-rail-preview-head' },
              h('span', { className: 'dsh-ph-rail-preview-title' }, t('railPreviewTitle', {
                group: previewMark.groupLabel,
                index: previewMark.ordinal,
              })),
              h('span', { className: 'dsh-ph-rail-preview-meta' }, t('railPreviewMeta', {
                phase: t(`phase.${previewPhase}`),
                time: formatClock(previewMark.report.at),
              })),
            ),
            h('p', { className: 'dsh-ph-rail-preview-text' }, previewMark.report.text),
          ),
        )
      }

      return h(
        'div',
        { ref: resetRootScroll, className: 'dsh-ph-view', 'data-dsh-progress-view': '', 'data-conversation-composer-overlay': '' },
        style,
        h(
          'div',
          {
            ref: scrollRef,
            className: 'dsh-ph-scroll',
            'data-dsh-progress-scroll': '',
            onScroll: syncActiveFromViewport,
          },
          h(
            'div',
            { className: 'dsh-ph-inner' },
            h(
              'header',
              { className: 'dsh-ph-head' },
              h(
                'div',
                { className: 'dsh-ph-head-main' },
                h('span', { className: 'dsh-ph-mark', 'aria-hidden': 'true' }, h(Icon, { shapes: reportMark })),
                h(
                  'div',
                  null,
                  h('h2', { className: 'dsh-ph-title', id: 'dsh-ph-title' }, t('title')),
                  h('p', { className: 'dsh-ph-intro' }, t('intro')),
                ),
              ),
              h(
                'span',
                { className: 'dsh-ph-privacy', 'data-dsh-progress-privacy': '' },
                h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: '1.8', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' }, lockMark.map(([tag, attrs], index) => h(tag, { key: index, ...attrs }))),
                t('privacy'),
              ),
            ),
            livePanel,
            h(
              'section',
              { className: 'dsh-ph-log', 'aria-labelledby': 'dsh-ph-title' },
              h(
                'div',
                { className: 'dsh-ph-section-head' },
                h('div', { className: 'dsh-ph-section-title' }, h('h3', null, t('logTitle')), reports.length > 0 ? h('span', { className: 'dsh-ph-report-count', 'data-dsh-progress-count': '' }, t('reportCount', { count: reports.length })) : null),
                reports.length > 1 ? h('span', { className: 'dsh-ph-order' }, t('oldestFirst')) : null,
              ),
              content,
            ),
          ),
        ),
        rail,
      )
    }
    ProgressReportView.displayName = 'ProgressReportView'

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, messages), 'progress-heartbeat: locale')
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'progress-heartbeat',
          order: 10,
          label: () => ctx.locale.bind(NS)('tabLabel'),
          locale: NS,
        }, ProgressReportView))
      },
    }
  },
})
