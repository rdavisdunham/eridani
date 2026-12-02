// Pure helpers for the remotea page: live agent sessions reported over the agent link.
export * from "./remotea-types";
export * from "./remotea-timeline";
export * from "./remotea-targets";
export * from "./remotea-draft";

import {
  ATTENTION_STATES,
  PLAN_STOPS,
  TALK_STOP,
  TERMINAL_RUN_STATES,
  ago,
  isSettled,
  modelLabel,
  runLabel,
} from "./remotea-timeline";
import type {
  AttentionGroup,
  AttentionKey,
  FocusResult,
  Host,
  Interview,
  LatestOnly,
  LiveState,
  PanelState,
  Parity,
  PendingControl,
  PlanDecision,
  Proposals,
  RemoteaSession,
  Run,
  RunAction,
  RunBase,
  RunCi,
  RunDetail,
  RunMerge,
  RunQuestion,
  UnmergedWork,
} from "./remotea-types";

const LABELS: Record<string, string> = {
  working: "Working", needs_you: "Needs you", idle: "Idle", restoring: "Restoring", lost: "Restoring", exited: "Ended",
};
export function stateLabel(state: string) {
  return LABELS[state] ?? state;
}
export function isLive(state: string | undefined | null) {
  return state === "working" || state === "needs_you" || state === "idle";
}
/** The Sessions drawer's two-word summary: host-reported state wins over the collector snapshot. */
export function liveChip(live: LiveState | null | undefined): { label: string; tone: "live" | "restoring" | "ended" } | null {
  if (!live?.state) return null;
  if (isLive(live.state)) return { label: "Live", tone: "live" };
  if (live.state === "restoring" || live.state === "lost") return { label: "Restoring", tone: "restoring" };
  return { label: "Ended", tone: "ended" };
}

/** "remotea 0.1.0 · build 76c5f62" (plus the "dirty" badge when the build had uncommitted changes); null when
 * the host said neither its version nor its build. */
export function versionLine(host: Host): { text: string; update: { latest: string; url: string | null } | null; dirty: boolean } | null {
  const build = host.build ?? (host.build_sha && host.build_sha !== "unknown" ? host.build_sha.slice(0, 7) : host.build_sha) ?? null;
  if (!host.version && !build) return null;
  const parts = [host.version ? "remotea " + host.version : "remotea", build ? "build " + build : "", host.update ? "update available" : ""];
  return { text: parts.filter(Boolean).join(" · "), update: host.update ?? null, dirty: !!host.build_dirty };
}

/** The warning a degraded host shows: its journal or outbox cannot persist, so it refuses effectful commands. */
export function hostWarning(host: Pick<Host, "degraded_reason">) {
  return host.degraded_reason ? "Host journal degraded: " + host.degraded_reason : null;
}

/** The page header's host line. `warning` is set while a host's journal is degraded (one line per host). */
export function hostSummary(hosts: Host[], now = Date.now()): { tone: "never" | "connected" | "offline"; text: string; warning?: string } {
  if (!hosts.length) return { tone: "never" as const, text: "No remotea server has connected yet." };
  const warnings = hosts.map(h => hostWarning(h) && (hosts.length > 1 ? `${h.name || h.machine || "remotea"}: ` : "") + hostWarning(h)).filter(Boolean);
  const warning = warnings.length ? { warning: warnings.join(" ") } : {};
  const online = hosts.filter(h => h.connected);
  if (online.length) return { tone: "connected" as const, text: online.map(h => h.name || h.machine || "remotea").join(", ") + " connected", ...warning };
  const last = hosts.map(h => h.last_seen_at).filter(Boolean).sort().at(-1) ?? null;
  return { tone: "offline" as const, text: "Disconnected · last seen " + ago(last, now), ...warning };
}

/** Needs-you first, then working, idle, restoring and ended; newest state first within each. */
export function orderSessions(items: RemoteaSession[]) {
  const rank = (s: RemoteaSession) => ["needs_you", "working", "idle", "restoring", "lost", "exited"].indexOf(s.live_state?.state ?? "exited");
  const time = (s: RemoteaSession) => (s.live_state?.since ? new Date(s.live_state.since).getTime() : 0);
  return [...items].sort((a, b) => rank(a) - rank(b) || time(b) - time(a));
}

export function paritySummary(parity: Parity | null) {
  if (!parity || !parity.total) return "No parity reports yet. Run the new collector in parity mode to compare it.";
  if (parity.clean) return `All ${parity.total} reported sessions match the current collector.`;
  const parts = [`${parity.matched} of ${parity.total} match`];
  if (parity.mismatched) parts.push(`${parity.mismatched} differ`);
  if (parity.missing) parts.push(`${parity.missing} unknown to the current collector`);
  const fields = Object.entries(parity.fields).slice(0, 4).map(([field, count]) => `${field} (${count})`);
  return parts.join(", ") + "." + (fields.length ? " Most different: " + fields.join(", ") + "." : "");
}

/** The "ready for cutover" indicator: seven clean parity days in a row retire the Python collector. */
export function cutoverSummary(parity: Parity | null): { ready: boolean; text: string } | null {
  const c = parity?.cutover;
  if (!c) return null;
  if (c.ready) return { ready: true, text: `Ready for cutover: ${c.needed} clean parity days in a row. See scripts/session_collector/README.md, "Retirement".` };
  const silent = c.days.slice(0, 2).every(d => !d.reports);
  return { ready: false, text: `Not ready for cutover: ${c.streak} of ${c.needed} clean days in a row` +
    (silent ? "; no parity reports since yesterday." : ".") };
}

export function place(item: Pick<RemoteaSession, "repo" | "branch" | "cwd">) {
  return [item.repo || item.cwd.split("/").filter(Boolean).at(-1), item.branch].filter(Boolean).join(" · ");
}

/** The chip on a live session saying where it came from. */
export function originLabel(item: Pick<RemoteaSession, "origin" | "run">) {
  if (item.origin === "run") return item.run?.origin === "session" ? "New session" : "Eridani run";
  if (item.origin === "other") return "Other harness";
  return "Opened in remotea";
}

/** The live sessions to list under the run cards: those not already shown as a run card (`shown`: the run ids on
 * the page), in the usual order. A run's session whose run is dismissed or not listed still shows, labelled. */
export function looseSessions(items: RemoteaSession[], shown: Set<string>) {
  return orderSessions(items.filter(s => !(s.origin === "run" && s.run && shown.has(s.run.id))));
}

/** The confirmation before dismissing a run from the page; an active run is stopped too. */
export function dismissQuestion(run: Pick<Run, "state" | "task">) {
  const title = run.task?.title ? `"${run.task.title}"` : "this run";
  return isSettled(run as Run) ? `Dismiss ${title} from this page? The task keeps its run history.`
    : `Stop the agent on ${title} and dismiss it from this page? The task keeps its run history.`;
}

/** The run header's base line: "based on main @ 1a2b3c4 · 3 behind · as of 2m ago"; null when the host did not say. */
export function baseLine(base: RunBase | null | undefined, now = Date.now()): string | null {
  if (!base?.sha) return null;
  const failed = base.fetch && !base.fetch.ok;
  const name = failed ? `local ${base.branch || base.ref} (fetch failed)` : (base.branch || base.ref.replace(/^origin\//, ""));
  const parts = [`based on ${name} @ ${base.sha.slice(0, 7)}`];
  if (typeof base.behind === "number") parts.push(base.behind ? `${base.behind} behind` : "up to date");
  if (base.as_of) parts.push("as of " + ago(base.as_of, now));
  return parts.join(" · ");
}

const LINEAR_WHAT = { in_progress: "In Progress", in_review: "In Review", done: "Done", comment: "Completion comment" } as const;
const LINEAR_STATUS: Record<string, string> = {
  queued: "queued", retrying: "retrying", posted: "posted", deferred: "waits for the start write", skipped: "not linked",
  blocked: "not sent", failed: "failed", unconfirmed: "unconfirmed: check Linear",
};
/** Linear sync outcomes are reported apart from the run: a failed write never undoes local work. */
export function linearOutcomes(run: Pick<Run, "linear">) {
  return (Object.keys(LINEAR_WHAT) as (keyof typeof LINEAR_WHAT)[]).flatMap(key => {
    const o = run.linear?.[key];
    if (!o || o.status === "skipped") return [];
    const detail = o.status === "blocked" || o.status === "failed" ? o.message || o.code || "" : "";
    return [{ key, text: `${LINEAR_WHAT[key]}: ${LINEAR_STATUS[o.status] ?? o.status}${detail ? " (" + detail + ")" : ""}`,
      tone: ["failed", "blocked", "unconfirmed"].includes(o.status) ? "warn" as const : "ok" as const, url: o.url ?? null }];
  });
}

const STAGES: Record<string, string> = {
  starting: "Starting", queued: "Starting", spawning: "Starting", interviewing: "Interviewing", planning: "Planning", replanning: "Planning",
  plan_reviewing: "Reviewing plan", reviewing_plan: "Reviewing plan", handing_off: "Starting", executing: "Working", working: "Working",
  verifying: "Checking results", judging: "Checking results", checking_results: "Checking results", awaiting_ci: "Awaiting CI", awaiting_approval: "Ready for review", ready_for_review: "Ready for review",
  completed: "Complete", complete: "Complete", stopped: "Stopped", failed: "Failed", capped: "Needs attention", stopping: "Stopping",
};
export function executionModeLabel(run: Run): string | null { return run.execution_mode === "legacy" ? "Legacy terminal session" : null; }
export function workflowStage(run: Run): string {
  if (run.stage) return STAGES[run.stage] ?? run.stage.replaceAll("_", " ");
  if (run.state === "needs_you" && ["plan_approval", "plan_review"].includes(run.state_reason)) return "Reviewing plan";
  if (run.state === "waiting_answer") return "Interviewing";
  if (run.state === "needs_you") return run.plan_revision ? "Working" : "Planning";
  return STAGES[run.state] ?? "Working";
}
export function workflowAttention(run: Run): string | null {
  if (run.controller === "terminal") return run.terminal_exited ? "Terminal session ended" : "Terminal has control";
  if (run.pause_reason === "permission_denied") return "Permission needs review";
  if (run.pause_reason === "receipt_uncertain") return "Delivery unconfirmed";
  if (run.paused || run.attention === "paused") return "Paused";
  if (run.attention === "error") return "Needs attention";
  if (run.attention === "decision" || ["needs_you", "waiting_answer", "awaiting_approval"].includes(run.state)) return run.state_reason === "plan_approval" || run.state === "awaiting_approval" ? "Needs your approval" : "Waiting for you";
  return null;
}

/** Which controls the drawer offers, and why one is off. Stop stays available while stopping (to force a kill). */
export function runControls(run: Run) {
  const settled = isSettled(run), stopping = run.state === "stopping";
  const offline = !run.host?.connected;
  const started = !!run.surf, terminal = run.controller === "terminal";
  const why = terminal ? "Terminal has control. Continue in the terminal." : settled ? "This run has finished." : stopping ? "The run is stopping." : offline ? "The remotea server is offline; it will receive this when it reconnects."
    : !started ? "The agent has not started yet." : "";
  return {
    message: { enabled: !terminal && !settled && !stopping && started, reason: why },
    steer: { enabled: !terminal && !settled && !stopping && started, reason: why },
    stop: { enabled: !settled, label: stopping ? (run.stop_mode === "kill" ? "Stopping…" : "Force stop") : "Stop", mode: stopping ? "kill" as const : "interrupt" as const },
    // At the final-plan stop the card's Approve starts the work; this one would complete the task unworked, so it
    // says so instead of reading as a second plan approval.
    approve: { enabled: !terminal && !settled && !stopping, primary: run.state === "awaiting_approval",
      label: run.state === "needs_you" && run.state_reason === "plan_approval" ? "Complete task" : "Approve",
      reason: settled ? "This run has finished." : stopping ? "The run is stopping." : "" },
    replan: { enabled: !terminal && started && ["executing", "needs_you", "awaiting_approval", "awaiting_integration", "awaiting_ci", "planning"].includes(run.state),
      reason: !started ? "The agent has not started yet." : "Re-plan works while the run is working, waiting for you or awaiting approval." },
    offline,
  };
}

/** The run row's line for a stopped run: the headline and the action (run_attention), else the one-line reason. */
export function stopLine(run: Pick<Run, "attention_detail" | "reason_text">) {
  const a = run.attention_detail;
  return a ? `${a.headline} ${a.action}` : run.reason_text;
}

/** The drawer's "Needs you" card for a run parked in needs_you (plan stops and planning recovery keep their own
 * cards): the headline, the action and the last output lines, with Approve (always offered: approving here overrides
 * the completion policy, so it asks first), Verify again (/judge: verify, then judge) and Send back to the agent (a
 * queued message, which resumes the run). Null when there is nothing to show. */
export function stopCard(run: RunDetail) {
  const a = run.attention_detail;
  if (!a || run.state !== "needs_you" || PLAN_STOPS.includes(run.state_reason) || run.state_reason === "no_plan" || run.state_reason === TALK_STOP) return null;
  const terminal = run.controller === "terminal";
  const hasVerify = !!run.plan?.verify;
  const passing = run.verification?.status === "passed" && run.verification.evidence === "fresh";
  const judgeable = !run.freestyle && !!run.turn_seq && !!run.plan?.criteria.length;
  const message = runControls(run).message;
  // verify_manual: nothing verified this run (no local check on the target, no CI on the pull request), so the
  // person is the verification step: "Verified, approve" records a manual verification; "Describe what's wrong" sends it back.
  const manual = run.state_reason === "verify_manual";
  return {
    headline: a.headline, action: a.action, lines: a.last_output ?? [],
    detail: a.detail && a.detail !== a.action && !a.headline.includes(a.detail) ? a.detail : "",
    manual,
    approve: { enabled: !terminal && (manual || !run.manual_pr_delivery_pending), label: manual ? "Verified, approve" : "Approve",
      confirm: manual ? run.manual_verification_needs_pr
        ? "Record your verification and continue to pull request delivery?"
        : "Nothing verified this run. Approve it as verified by you?"
        : run.state_reason.startsWith("ci_") ? "GitHub CI has not passed on the pull request; approve anyway?"
        : hasVerify && !passing ? "Verification has no passing run; approve anyway?"
        : "The judge has not found the criteria met; approve anyway?",
      button: manual ? "Approve as verified" : "Approve anyway" },
    verifyAgain: { enabled: !terminal && judgeable, label: hasVerify ? "Verify again" : "Judge again",
      reason: terminal ? "Terminal has control." : run.freestyle ? "Freestyle is on, so the judge is off."
        : !run.turn_seq ? "The agent has not finished a turn yet." : !run.plan?.criteria.length ? "The plan has no success criteria." : "" },
    sendBack: { enabled: message.enabled, reason: message.reason, label: manual ? "Describe what's wrong" : "Send back to the agent" },
  };
}

/** The drawer's Reopen terminal button (run_reopen.py), beside Open terminal in remotea and first in its fallback: only
 * while the server offers it (the agent exited, the host can resume it in place) or a reopen is on its way, then
 * pending. Null when it is not offered. */
export function reopenButton(run: Pick<Run, "reopen">) {
  const r = run.reopen;
  if (!r || !(r.available || r.pending)) return null;
  return { enabled: r.available, label: r.pending ? "Reopening terminal…" : "Reopen terminal",
    reason: r.pending ? r.why ?? "" : "Resume the agent's conversation in its own terminal, still bound to this run" };
}

/** The task detail's Run button: hidden unless remotea is on; disabled with a reason when no host can take it. */
export function runButton(enabled: boolean, hosts: Host[], active: Run | null) {
  if (!enabled) return { visible: false, disabled: true, label: "Run", reason: "" };
  if (active) return { visible: true, disabled: false, label: "Open run", reason: runLabel(active.state), run: active.id };
  if (!hosts.length) return { visible: true, disabled: true, label: "Run", reason: "Connect your remotea server first (Settings → Connections)." };
  if (!hosts.some(h => h.connected)) return { visible: true, disabled: true, label: "Run", reason: "The remotea server is offline." };
  return { visible: true, disabled: false, label: "Run", reason: "" };
}

/** How the questions card treats a question: answer here, waiting for the agent, terminal only, or done. */
export function questionMode(q: RunQuestion, run: Pick<Run, "structured_answers" | "generation" | "state" | "controller">) {
  if (["accepted", "answered_locally", "canceled", "expired"].includes(q.status)) return "closed" as const;
  if (q.status === "submitted") return "pending" as const;
  if (run.controller === "terminal" || !run.structured_answers || !q.remote_answerable || q.status === "timed_out" || q.status === "failed") return "terminal" as const;
  if (q.generation !== run.generation || isSettled(run as Run) || run.state === "stopping") return "closed" as const;
  return "answer" as const;
}

/** Answers for one group, from chosen option ids and free text per item. Returns null until every item has one. */
export function buildAnswers(q: RunQuestion, picked: Record<string, string[]>, typed: Record<string, string>) {
  const answers = q.items.map(item => {
    const choice_ids = (picked[item.id] ?? []).filter(id => item.choices?.some(c => c.id === id));
    const text = (typed[item.id] ?? "").trim();
    return { item_id: item.id, ...(choice_ids.length ? { choice_ids } : {}), ...(text ? { text } : {}) };
  });
  return answers.every(a => "choice_ids" in a || "text" in a) ? answers : null;
}

/** The open interviews the page offers to answer: while interviewing, and while parked in needs_you (e.g. on its wall
 * clock) with the interview open for the current generation. The backend decides; a refusal shows on the form. */
export function answerableInterviews(run: Pick<RunDetail, "state" | "generation" | "interviews">): Interview[] {
  const open = (run.interviews ?? []).filter(i => i.status === "open");
  if (run.state === "interviewing") return open;
  return run.state === "needs_you" ? open.filter(i => i.generation === run.generation) : [];
}

/** Interview answers keyed by question id; null until every question has an allowed answer. */
export function interviewAnswers(interview: Interview, picked: Record<string, string[]>, typed: Record<string, string>) {
  const answers: Record<string, string | string[]> = {};
  for (const q of interview.questions) {
    const labels = new Set(q.options.map(o => o.label));
    const chosen = (picked[q.id] ?? []).filter(l => labels.has(l));
    const text = (typed[q.id] ?? "").trim();
    if ((!chosen.length && !text) || (!q.multi && chosen.length > 1)) return null;
    if (chosen.length && text) {
      const answer = `${q.multi ? "Selected options: " : ""}${chosen.join("; ")}\n\nNotes: ${text}`;
      answers[q.id] = q.multi ? [answer] : answer;
    } else answers[q.id] = q.multi ? (chosen.length ? chosen : [text]) : (chosen[0] ?? text);
  }
  return answers;
}

/** An option the agent marked as its recommendation ("(Recommended)" in the label or description). */
export function recommended(option: { label: string; description?: string }) {
  return /recommended/i.test(option.label) || /recommended/i.test(option.description ?? "");
}

/** Recommended options first, the rest in the agent's order. */
export function orderOptions<T extends { label: string; description?: string }>(options: T[]) {
  return [...options.filter(recommended), ...options.filter(o => !recommended(o))];
}

/** The plan-review request: one decision per proposed criterion change, plus verify and policy. */
export function planReviewBody(proposals: Proposals, decisions: Record<string, PlanDecision>, verify: "accept" | "keep",
  completion_policy: "accept" | "keep", expected_revision: number) {
  return {
    decisions: (proposals.criteria ?? []).map(c => {
      const d = decisions[c.id] ?? { accept: true, text: "" };
      const text = d.text.trim();
      return { id: c.id, accept: d.accept, ...(d.accept && c.change === "reword" && text && text !== c.proposed ? { text } : {}) };
    }),
    verify: proposals.verify ? verify : "keep", completion_policy: proposals.completion_policy ? completion_policy : "keep",
    expected_revision,
  };
}

/** A run that is stopping while its computer is offline: the stop cannot be confirmed, and the owner may close the
 * run anyway (POST /remotea/runs/{id}/stop/close). Never offered while the computer can still answer. */
export function canCloseUnconfirmedStop(run: Pick<Run, "state" | "host">): boolean {
  return run.state === "stopping" && !!run.host && !run.host.connected;
}
export const CLOSE_UNCONFIRMED_STOP = "Close this run without confirmation? The computer it ran on is offline, so Eridani cannot confirm the agent stopped. If that computer comes back, the agent may still be running there until it is cleaned up.";

/** The agent's latest message in an open brainstorm: its last finished turn of the current generation. */
export function brainstormSaid(run: Pick<RunDetail, "turns" | "generation">): string {
  const mine = (run.turns ?? []).filter(t => t.role !== "user" && t.text.trim() && t.generation === run.generation);
  return mine.length ? mine.reduce((a, b) => (b.seq >= a.seq ? b : a)).text.trim() : "";
}

/** Who acts on a hyperplan run now, for the drawer header and run rows: "Planning · Fable", "Reviewing 1/2 · GPT-6
 * Astra", "Handing off → Sonnet", "Working · Sonnet". Null for a classic run (one agent, nothing to tell apart) and
 * a settled one. */
export function actorChip(run: Pick<Run, "state" | "roles" | "actor">): string | null {
  const a = run.actor;
  if (!run.roles || !a || a.role === "agent" || TERMINAL_RUN_STATES.includes(run.state)) return null;
  const who = modelLabel(a.harness, a.model);
  if (run.state === "handing_off") return `Handing off → ${who}`;
  if (a.role === "reviewer") return `Reviewing ${a.round ?? "?"}/${a.rounds ?? "?"} · ${who}`;
  return `${a.role === "worker" ? "Working" : "Planning"} · ${who}`;
}

/** needs_you(host_busy): which session waits for a free slot on the host, and that Eridani keeps retrying. */
export function hostBusyText(run: Pick<Run, "state" | "state_reason" | "actor" | "handoff" | "host">): string | null {
  if (run.state !== "needs_you" || run.state_reason !== "host_busy") return null;
  const host = run.host?.name || "the remotea server";
  const a = run.actor;
  const who = a?.role === "reviewer" ? `The reviewer for round ${a.round ?? "?"} (${modelLabel(a.harness, a.model)})`
    : run.handoff && !run.handoff.done ? `The worker (${modelLabel(run.handoff.worker.harness, run.handoff.worker.model)})`
    : "The next session";
  return `${who} cannot start: ${host} already runs as many agents as it allows. Eridani keeps retrying every few minutes; `
    + "stop another run or raise limits.maxRuns on the host to let it start now.";
}

/** The plan-review body for the final-plan stop (needs_you(plan_approval)): approve, or revise with a note. */
export function planApprovalBody(action: "approve" | "revise", note: string, expected_revision: number) {
  const text = note.trim();
  return { action, ...(action === "revise" && text ? { note: text } : {}), expected_revision };
}

/** Needs-you and questions first, then working runs, then the rest, newest first. */
export function orderRuns(runs: Run[]) {
  const rank = (r: Run) => (["needs_you", "waiting_answer", "awaiting_approval", "awaiting_integration"].includes(r.state) ? 0 : isSettled(r) ? 2 : 1);
  return [...runs].sort((a, b) => rank(a) - rank(b) || new Date(b.state_since).getTime() - new Date(a.state_since).getTime());
}

/** ?view=remotea&run=<id> from a push notification opens that run's drawer. */
export function linkedRun(search: string) {
  const id = new URLSearchParams(search).get("run");
  return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

export const PANEL_STORAGE_KEY = "eri-run-panel";

/** The panel on load: the run from `?run=` (push deep links, reloads) and whether it was left collapsed. */
export function restorePanel(search: string, stored: string | null): PanelState {
  return { run: linkedRun(search), collapsed: stored === "rail" };
}
export function storedPanel(panel: PanelState): string | null {
  return panel.collapsed ? "rail" : null;
}

export function runsByTask(runs: Run[]): Map<string, Run> {
  const map = new Map<string, Run>();
  for (const run of orderRuns(runs)) if (run.task && !map.has(run.task.id)) map.set(run.task.id, run);
  return map;
}

/** The collapsed rail's dot: what the open run needs right now. */
export function railDot(run: Run | undefined): { tone: "attention" | "working" | "settled" | "unknown"; label: string } {
  if (!run) return { tone: "unknown", label: "Run" };
  if (run.stage || run.paused) return { tone: isSettled(run) ? "settled" : workflowAttention(run) ? "attention" : "working", label: [workflowStage(run), workflowAttention(run)].filter(Boolean).join(" · ") };
  if (run.state === "needs_you" && run.state_reason === "plan_approval") return { tone: "attention", label: "Approve plan" };
  if (ATTENTION_STATES.includes(run.state)) return { tone: "attention", label: runLabel(run.state) };
  if (isSettled(run)) return { tone: "settled", label: runLabel(run.state) };
  return { tone: "working", label: runLabel(run.state) };
}

/** A task row's Run control: start a run, or open the one that exists (labelled by what it needs). */
export function runChip(run: Run | undefined, hosts: Host[]):
  { kind: "start"; label: "Run"; disabled: boolean; reason: string } |
  { kind: "open"; label: string; attention?: string | null; tone: "attention" | "working"; run: string } {
  if (run && !isSettled(run)) {
    if (run.stage || run.paused) return { kind: "open", label: workflowStage(run), attention: workflowAttention(run), tone: workflowAttention(run) ? "attention" : "working", run: run.id };
    if (run.state === "awaiting_approval") return { kind: "open", label: "Approve", tone: "attention", run: run.id };
    if (run.state === "needs_you" && run.state_reason === "plan_approval") return { kind: "open", label: "Approve plan", tone: "attention", run: run.id };
    if (ATTENTION_STATES.includes(run.state)) return { kind: "open", label: "Needs you", tone: "attention", run: run.id };
    if (["queued", "spawning"].includes(run.state)) return { kind: "open", label: "Starting", tone: "working", run: run.id };
    return { kind: "open", label: "Running", tone: "working", run: run.id };
  }
  const button = runButton(true, hosts, null);
  return { kind: "start", label: "Run", disabled: button.disabled, reason: button.reason };
}

// ---------------------------------------------------------------- attention-first grouping (E-Q5)

/** Groups in the order a human acts on them; `action` groups count toward the Runs badge. */
export const ATTENTION_GROUPS: { key: AttentionKey; verb: string; action: boolean }[] = [
  { key: "confirm", verb: "Confirm Dani's proposal", action: true },
  { key: "answer", verb: "Answer a question", action: true },
  { key: "review_plan", verb: "Review the plan", action: true },
  { key: "repair", verb: "Repair the host or setup", action: true },
  { key: "inspect", verb: "Inspect the failed check", action: true },
  { key: "approve", verb: "Approve", action: true },
  { key: "unmerged", verb: "Resolve unmerged work", action: true },
  { key: "working", verb: "Working", action: false },
  { key: "done", verb: "Done", action: false },
];
// needs_you reasons the host or its setup must fix (verify_infra: a verification that could not run).
// host_busy: the host is at limits.maxRuns, so a reviewer or the worker cannot start until a slot frees up.
// ci_unavailable: the host cannot report GitHub CI (remotea without ci.status).
const REPAIR_REASONS = new Set(["host_offline", "surface_lost", "exited", "spawn_expired", "delivery_uncertain", "verify_infra", "host_busy", "ci_unavailable",
  // The agent's own session failed (run_trouble.py): usage ran out, signed out, or the harness reported an error.
  "rate_limited", "auth_expired", "agent_errored"]);
const ANSWER_REASONS = new Set(["question_timed_out", "brainstorm"]);
const UNMERGED_REASONS = new Set(["awaiting_merge"]);

/** One line for a run that changed model by itself, or null. */
export function modelFallbackLine(run: Pick<Run, "model_fallback">): string | null {
  const moved = run.model_fallback;
  return moved ? `Changed model: ${moved.from ?? "the first model"} could not go on (${moved.why}), so this run carries on under ${moved.to}.` : null;
}

function hostOffline(run: Run, hosts: Host[]) {
  if (!run.host) return false;
  const known = hosts.find(h => h.id === run.host!.id);
  return known ? !known.connected : !run.host.connected;
}
function unmergedFor(run: Run, unmerged: UnmergedWork[]) {
  // GitHub says the pull request is merged (or closed): nothing left to resolve, whatever the worktree still holds.
  if (run.merge?.status === "merged" || run.merge?.status === "closed") return false;
  return !!run.branch && unmerged.some(w => w.branch === run.branch && w.host_id === run.host?.id && !w.active);
}

/** The next human action a run waits for. A run whose host is offline (or whose setup broke) needs a repair before
 * anything the agent could do; settled runs with unmerged work on their branch still need resolving. */
export function attentionKey(run: Run, hosts: Host[] = [], unmerged: UnmergedWork[] = []): AttentionKey {
  if (isSettled(run)) return unmergedFor(run, unmerged) ? "unmerged" : "done";
  if (run.state === "stopping") return "working";
  if (run.state === "waiting_answer" || run.state === "interviewing") return "answer";
  if (run.state === "awaiting_approval") return "approve";
  if (run.state === "awaiting_integration") return "unmerged";
  if (run.state === "needs_you") {
    if (PLAN_STOPS.includes(run.state_reason)) return "review_plan";
    if (REPAIR_REASONS.has(run.state_reason) || hostOffline(run, hosts)) return "repair";
    if (ANSWER_REASONS.has(run.state_reason)) return "answer";
    if (UNMERGED_REASONS.has(run.state_reason)) return "unmerged";
    return "inspect";
  }
  return hostOffline(run, hosts) ? "repair" : "working";
}

/** Runs (and Dani's proposals) grouped by the next human action, in the order to act on them; empty groups left out.
 * Within a group the run that changed most recently comes first. */
export function attentionGroups(runs: Run[], pending: PendingControl[], hosts: Host[] = [], unmerged: UnmergedWork[] = []): AttentionGroup[] {
  const sorted = [...runs].sort((a, b) => new Date(b.state_since).getTime() - new Date(a.state_since).getTime());
  return ATTENTION_GROUPS.map(g => {
    const inGroup = sorted.filter(r => attentionKey(r, hosts, unmerged) === g.key);
    const waiting = g.key === "confirm" ? pending : [];
    return { ...g, runs: inGroup, pending: waiting, count: inGroup.length + waiting.length };
  }).filter(g => g.count > 0);
}

/** The topbar Runs button: the badge counts what needs an action from you (proposals to confirm, questions, plan
 * reviews, repairs, failed checks, approvals, unmerged work), not runs that are just working. */
export function runsBadge(runs: Run[], pending: PendingControl[], hosts: Host[] = []) {
  const active = runs.filter(r => !isSettled(r));
  const groups = attentionGroups(active, pending, hosts);
  const count = groups.filter(g => g.action).reduce((n, g) => n + g.count, 0);
  const working = active.length - groups.filter(g => g.action).reduce((n, g) => n + g.runs.length, 0);
  const parts = [count ? `${count} need${count === 1 ? "s" : ""} you` : "", working ? `${working} working` : ""].filter(Boolean);
  return { count, attention: count > 0, aria: "Runs" + (parts.length ? ", " + parts.join(", ") : "") };
}

// ---------------------------------------------------------------- the run drawer's requests and controls

export function latestOnly(): LatestOnly {
  let seq = 0, controller: AbortController | null = null;
  return {
    begin() {
      controller?.abort();
      const mine = ++seq, own = new AbortController();
      controller = own;
      return { signal: own.signal, current: () => mine === seq };
    },
    cancel() { controller?.abort(); controller = null; seq++; },
  };
}

/** Load one run for the drawer through the guard. Null means "ignore this response": a newer request superseded
 * it, or the server answered for a run other than the one asked for. */
export async function latestRun<T extends { id: string }>(guard: LatestOnly, id: string, load: (signal: AbortSignal) => Promise<T>):
  Promise<{ run: T } | { error: unknown } | null> {
  const request = guard.begin();
  try {
    const run = await load(request.signal);
    return request.current() && run.id === id ? { run } : null;
  } catch (error) {
    return request.current() ? { error } : null;
  }
}

const ACTION_PATHS: Record<RunAction, string> = {
  message: "message", steer: "message", replan: "replan", verify: "verify", "verify-config": "verify-config",
  freestyle: "freestyle", approve: "approve", stop: "stop", criteria: "criteria", judge: "judge",
};

/** The URL and body of a drawer control, bound to the run on screen (never the panel's id prop) and carrying the
 * state_revision the reader saw, so the server refuses it with REVISION_CONFLICT if the run moved on. Null while
 * the loaded run is not the one the panel asked for: every control is disabled then. */
export function runAction(run: Pick<Run, "id" | "state_revision"> | null, id: string, action: RunAction, values: Record<string, unknown> = {}) {
  if (!run || run.id !== id) return null;
  // Stop stays unconditional: it is the emergency path and must work from a stale view, so it sends no revision.
  const body = action === "stop" ? { ...values } : { ...values, expected_revision: run.state_revision };
  return { url: `/remotea/runs/${run.id}/${ACTION_PATHS[action]}`, body };
}

/** Shown (instead of an error) when a control was refused because the run changed; the drawer reloads it. */
export const RUN_CHANGED = "This run changed; reloaded";
export function isRevisionConflict(error: unknown) {
  return (error as { code?: unknown } | null)?.code === "REVISION_CONFLICT";
}

/** Why the tab could not be brought forward, in words (the reasons the route returns). */
export const FOCUS_TEXT: Record<string, string> = {
  no_desktop: "No remotea desktop app is connected to this host right now.",
  host_offline: "The remotea server is offline.",
  no_surface: "This run's terminal is not open on the host any more.",
  host_too_old: "This host's remotea server is too old to open terminals from here; update it.",
  no_answer: "The remotea server did not answer in time.",
  failed: "The remotea server could not open the terminal.",
};

/** A path as one POSIX shell word: single-quoted unless it is plainly safe. */
export function shellWord(value: string) {
  return /^[A-Za-z0-9_./~:@%+=,-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

/** The worker resume command's label: a last resort, since it starts a terminal remotea does not bind to the run. */
export const RESUME_COMMAND_LABEL = "Last resort: resume the agent in a separate terminal, not connected to this run (run it on the host)";

/** Where to find the terminal by hand when the tab could not be brought forward: the host, the worktree and branch,
 * Reopen terminal (`reopen`, run.reopen: the agent resumes in its own terminal, still bound to the run) when the
 * server offers it, and commands to copy: `cd` into the worktree, `remotea screen` to look, and last the worker's
 * resume command when Eridani has one (it opens a separate terminal that loses the run's binding, token and verify). */
export function terminalFallback(run: Pick<Run, "host" | "worktree" | "branch" | "surf" | "reopen"> & { worker_resume_command?: string | null },
  result: FocusResult | null) {
  const reason = result && !result.sent ? result.reason : null;
  const commands: { label: string; command: string }[] = [];
  if (run.worktree) commands.push({ label: "Open a shell in the worktree", command: "cd " + shellWord(run.worktree) });
  if (run.surf && /^surf-[A-Za-z0-9_-]+$/.test(run.surf))
    commands.push({ label: "See the terminal's screen", command: "remotea screen " + run.surf });
  if (run.worker_resume_command) commands.push({ label: RESUME_COMMAND_LABEL, command: run.worker_resume_command });
  return {
    reopen: reopenButton(run),
    message: reason ? (FOCUS_TEXT[reason] ?? FOCUS_TEXT.failed) + (result && !result.sent && result.detail ? " (" + result.detail + ")" : "") : "",
    host: run.host?.name || "the remotea host",
    worktree: run.worktree || null,
    branch: run.branch || null,
    commands,
  };
}

/** The Open-in-remotea button's tooltip: what it will do, or why it cannot. */
export function focusTitle(run: Pick<Run, "host" | "surf">) {
  if (!run.surf) return "This run has no terminal yet";
  return "Open this run's terminal in the remotea app" + (run.host?.name ? " on " + run.host.name : "");
}

/** The status line after a successful focus. */
export function focusSentText(run: Pick<Run, "host">, result: FocusResult) {
  if (!result.sent) return "";
  const where = run.host?.name ? " on " + run.host.name : "";
  return "Brought the terminal forward in remotea" + where + ".";
}

// ---------------------------------------------------------------- GitHub CI (run_ci.py)

const CI_WORDS: Record<NonNullable<RunCi["state"]>, string> = {
  requested: "CI pending", pending: "CI pending", absent: "CI not started", no_pr: "CI: no pull request",
  unpushed: "CI: not pushed", cancelled: "CI cancelled", passed: "CI passing", failed: "CI failing",
};

/** The CI chip on a run row and in the drawer: pending, passing or failing, linked to the checks. Null without CI. */
export function ciChip(ci: RunCi | null | undefined): { label: string; tone: "ok" | "warn" | "plain"; href: string | null; title: string } | null {
  if (!ci?.state) return null;
  const tone = ci.state === "passed" ? "ok" as const : ci.state === "failed" ? "warn" as const : "plain" as const;
  const head = ci.head_sha ? ` on ${ci.head_sha.slice(0, 7)}` : "";
  const running = ci.checks.filter(c => c.bucket === "pending").map(c => c.name);
  const title = ci.state === "failed" ? `Failed${head}: ${ci.failed.map(f => f.name).join(", ") || "a check"}`
    : ci.state === "pending" && running.length ? `Running${head}: ${running.join(", ")}` : CI_WORDS[ci.state] + head;
  return { label: CI_WORDS[ci.state], tone, href: ci.run_url || ci.pr_url, title };
}

const MERGE_SEND_BACK: Partial<Record<RunMerge["status"], string>> = {
  conflicts: "The pull request has merge conflicts with {base}. Merge {base} into the branch, resolve the conflicts, run the checks and push.",
  ci_failed: "GitHub CI is failing on the pull request. Fix the failing checks and push.",
};

/** The drawer's merge panel (run_merge.py): its main button, its line, and what Send back says. Null when the
 * run has no merge facts (older Eridani). */
export function mergePanel(merge: RunMerge | null | undefined) {
  if (!merge) return null;
  const base = merge.pr?.base || "main";
  // Update branch whenever it is the only move (behind, or behind with failing CI).
  const action: "merge" | "update" | "none" = merge.status === "behind" || merge.status === "updating"
    || (merge.can_update && !merge.can_merge) ? "update" : ["merged", "closed"].includes(merge.status) ? "none" : "merge";
  // While a click is with the host, the button names what is happening, not the next move.
  const label = merge.status === "updating" ? "Updating…" : action === "update" ? "Update branch"
    : merge.status === "merging" ? "Merging…" : `Merge into ${base}`;
  const enabled = action === "update" ? merge.can_update : merge.can_merge;
  const sendBack = MERGE_SEND_BACK[merge.status]?.replaceAll("{base}", base) ?? null;
  const refused = merge.op?.state === "refused" ? `GitHub refused the last ${merge.op.kind === "pr.update_branch" ? "update" : "merge"}${merge.op.message ? ": " + merge.op.message : "."}`
    : merge.op?.state === "failed" || merge.op?.state === "uncertain" ? `The host could not finish the last ${merge.op.kind === "pr.update_branch" ? "update" : "merge"}${merge.op.message ? ": " + merge.op.message : "."}`
    : merge.op?.state === "unanswered" ? `The host did not answer the last ${merge.op.kind === "pr.update_branch" ? "update" : "merge"}; check that remotea is running, then try again.` : null;
  const tone = merge.status === "merged" ? "ok" as const : ["ci_failed", "conflicts", "closed"].includes(merge.status) ? "warn" as const : "plain" as const;
  return { action, label, enabled, line: merge.detail, sendBack, refused: ["merged", "merging", "updating"].includes(merge.status) ? null : refused, tone,
    // The drawer asks the host again while the answer can still change on its own.
    poll: ["unknown", "waiting_ci", "merging", "updating"].includes(merge.status) };
}

/** The drawer's CI card: while awaiting CI, how long it has waited and when it gives up; when CI failed, the jobs
 * and the log lines the agent was sent. Null when there is nothing to say beyond the chip. */
export function ciCard(run: Pick<Run, "state" | "ci">, now = Date.now()) {
  const ci = run.ci;
  if (!ci) return null;
  const chip = ciChip(ci);
  const waiting = run.state === "awaiting_ci";
  if (!waiting && ci.state !== "failed") return null;
  const minutes = (from: string | null, to: number) => from ? Math.max(0, Math.round((to - new Date(from).getTime()) / 60_000)) : null;
  const waited = waiting ? minutes(ci.since, now) : null;
  const left = waiting && ci.wait_until ? Math.max(0, Math.round((new Date(ci.wait_until).getTime() - now) / 60_000)) : null;
  const head = ci.head_sha ? ci.head_sha.slice(0, 7) : null;
  const line = waiting
    ? `Waiting ${waited ?? 0} min for GitHub CI${head ? " on " + head : ""}` + (left !== null ? `; needs you in ${left} min if it has not finished.` : ".")
    : `GitHub CI failed${head ? " on " + head : ""}; the agent was sent the failed jobs and the log.`;
  return { title: waiting ? "Awaiting CI" : "CI failed", line, chip, failed: ci.state === "failed" ? ci.failed : [],
    log: ci.state === "failed" ? ci.log : [], error: waiting ? ci.error : null, waited };
}
