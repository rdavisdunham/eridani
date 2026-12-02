import {
  HARNESSES,
  type Attempt,
  type DetailPage,
  type Fact,
  type HistoryEntry,
  type Host,
  type PacketTests,
  type PlanReviewRow,
  type ReviewPacket,
  type Run,
  type RunCommand,
  type RunDetail,
  type RunQuestion,
  type RunState,
  type TimelineEntry,
  type VerificationFact,
} from "./remotea-types";

/** The page refreshes on the change feed; this is the fallback when the feed is quiet or offline. */
export const REMOTEA_POLL_MS = 10_000;
export const POLICY_TEXT: Record<string, string> = { code_ready: "Done when the code is ready", pr_open: "Done when a pull request is open", pr_merged: "Done when the pull request is merged" };

/** The verification could not run on the host (setup, not the code): the run needs you, the agent gets no gap. */
export const infraAttempt = (a: Pick<Attempt, "kind" | "category">) => a.kind === "verify" && !!a.category?.startsWith("infra_");

export const TERMINAL_RUN_STATES: RunState[] = ["completed", "stopped", "capped", "failed"];
/** States where the run waits on the human; the panel rail, row chips and the Runs badge highlight them. */
export const ATTENTION_STATES: RunState[] = ["needs_you", "waiting_answer", "awaiting_approval", "awaiting_integration", "interviewing"];
export const PLAN_STOPS = ["plan_review", "plan_approval"];
/** The stop of an open brainstorm: the agent waits for the owner's reply; nothing to approve, verify or review yet. */
export const TALK_STOP = "brainstorm";

const RUN_LABELS: Partial<Record<RunState, string>> = {
  queued: "Queued", spawning: "Starting", executing: "Working", waiting_answer: "Asked you", needs_you: "Needs you",
  awaiting_approval: "Awaiting approval", stopping: "Stopping…", completed: "Completed", stopped: "Stopped",
  capped: "Turn cap", failed: "Failed", interviewing: "Interviewing", planning: "Planning", verifying: "Verifying",
  judging: "Judging", awaiting_integration: "Awaiting integration", awaiting_ci: "Awaiting CI", replanning: "Replanning",
  plan_reviewing: "Reviewing plan", handing_off: "Handing off",
};
export function runLabel(state: RunState) {
  return RUN_LABELS[state] ?? state;
}
export function isSettled(run: Pick<Run, "state">) {
  return TERMINAL_RUN_STATES.includes(run.state);
}

export function ago(value: string | null, now = Date.now()) {
  if (!value) return "never";
  const seconds = Math.max(0, Math.round((now - new Date(value).getTime()) / 1000));
  if (seconds < 60) return seconds < 10 ? "just now" : seconds + "s ago";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours + "h ago";
  return Math.round(hours / 24) + "d ago";
}

/** How long since `value`, compactly ("12s", "4m", "3h", "2d"). */
export function elapsed(value: string, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - new Date(value).getTime()) / 1000));
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m";
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? hours + "h" : Math.floor(hours / 24) + "d";
}

/** "Fable", "GPT-6 Astra": a model's label from HARNESSES, else its id (else the harness's label). */
export function modelLabel(harness: string, model: string) {
  if (model === "gpt-6.1-sol") return "GPT-6.1 Sol";
  const h = HARNESSES.find(x => x.id === harness);
  return (h?.models as readonly { id: string; label: string }[] | undefined)?.find(m => m.id === model)?.label || model || h?.label || harness;
}

/** The header's verify control: which command runs after each turn, or that none does and what could. A command
 * the host reports not ready says so (the run would record a failed verification, not a test result). */
export function verifyLine(run: Pick<RunDetail, "plan" | "verify_options" | "verify_readiness">) {
  const current = run.plan?.verify?.verify_id ?? null;
  const options = run.verify_options ?? [];
  const notReady = (id: string) => run.verify_readiness?.[id]?.ready === false;
  const why = (id: string) => `${id} is not ready on the host: ${run.verify_readiness?.[id]?.reason || "it cannot run"}`;
  if (current) return { current, options, canSet: options.length > 1,
    text: `Verified by ${current} after each turn` + (notReady(current) ? ` (${why(current)})` : "") };
  if (!run.plan?.criteria?.length) return { current, options, text: "", canSet: false };
  const unready = options.filter(notReady);
  return { current, options, canSet: options.length > 0,
    text: (options.length ? "No verify command: test results cannot be recorded" : "This target offers no verify command")
      + (unready.length ? `; ${unready.map(why).join("; ")}` : "") };
}

/** The newest attempt of a kind (the API lists newest first). */
export function latestAttempt(run: Pick<RunDetail, "attempts">, kind: Attempt["kind"]) {
  return (run.attempts ?? []).find(a => a.kind === kind) ?? null;
}

/** Each frozen criterion with the latest judge's status and evidence (pending until a verdict exists). */
export function criteriaEvidence(run: Pick<RunDetail, "plan" | "attempts">) {
  const judged = (run.attempts ?? []).find(a => a.kind === "judge" && a.criteria);
  const byId = new Map((judged?.criteria ?? []).map(c => [c.id, c]));
  return (run.plan?.criteria ?? []).map(c => {
    const found = byId.get(c.id);
    return { ...c, status: found?.status ?? "pending", evidence: found?.evidence ?? "", turn: judged?.turn_seq ?? null };
  });
}

// ---------------------------------------------------------------- the review packet beside Approve (E-Q3)

const PR_NUMBER = /\/(?:pull|merge_requests)\/(\d+)/;
/** "PR #12" for a GitHub/GitLab link, else the link's path. */
export function prLabel(url: string) {
  const number = PR_NUMBER.exec(url)?.[1];
  return number ? "PR #" + number : url.replace(/^https?:\/\//, "");
}
/** "just now", "4 min ago", "2 h ago": how old the evidence is, spoken the way control_status says it. */
export function evidenceAge(value: string | null | undefined, now = Date.now()) {
  if (!value) return "";
  const seconds = Math.max(0, (now - new Date(value).getTime()) / 1000);
  if (seconds < 90) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 36 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}
const PACKET_TESTS: Record<string, string> = { passed: "tests passed", stale: "tests stale (the code changed during the run)",
  timed_out: "tests timed out", running: "tests running" };
const OPEN_QUESTION = new Set(["open", "submitted", "timed_out"]);

/** What a reviewer needs beside Approve: the frozen criteria with the latest verdict per criterion, the changes (PR
 * links, branch state), the latest verification with stale/incomplete markers and its age, open questions, and the
 * judge's full reason. Null while the run is working (nothing to review) or in a plan review (PlanReview shows it).
 * agent_control.review_packet builds the same sentence for control_status. */
export function reviewPacket(run: RunDetail, now = Date.now()): ReviewPacket | null {
  const parked = run.state === "awaiting_approval" || (run.state === "needs_you" && !PLAN_STOPS.includes(run.state_reason) && run.state_reason !== TALK_STOP);
  if (!parked && !isSettled(run) && run.state !== "stopping") return null;
  const word = { met: "met", not_met: "not met", unclear: "unknown", pending: "unknown" } as const;
  const criteria = criteriaEvidence(run).map(c => ({ id: c.id, text: c.text, status: word[c.status as keyof typeof word] ?? "unknown",
    evidence: c.evidence }));
  const met = criteria.filter(c => c.status === "met").length;
  const judge = (run.attempts ?? []).find(a => a.kind === "judge" && a.status === "done") ?? null;
  const judgedEarlierPlan = !!judge && judge.plan_revision !== run.plan_revision;
  const verify = (run.attempts ?? []).find(a => a.kind === "verify" && a.initiator !== "host") ?? null;
  let tests: PacketTests | null = null, testsLine: string;
  if (!verify) testsLine = run.plan?.verify?.verify_id ? "tests not run yet" : "no verify command, so no test result is recorded";
  else {
    // A verification that could not run (an infra category) says nothing about the code: name the host fix instead.
    const status = infraAttempt(verify) ? `verification could not run (${verify.action || verify.status.replace("_", " ")})`
      : verify.status === "failed" ? "tests failed" + (verify.exit_code != null ? ` (exit ${verify.exit_code})` : "")
      : PACKET_TESTS[verify.status] ?? "tests " + verify.status.replace("_", " ");
    const age = evidenceAge(verify.updated_at || verify.created_at, now);
    const isolated = verify.isolated ?? null;
    const markers = [
      verify.status === "stale" ? "stale: the code changed during the run" : "",
      verify.workspace_complete === false ? "workspace incomplete: " + ((verify.workspace_reasons ?? []).join("; ") || "not fully read") : "",
      isolated === false ? "not sandboxed" + (verify.isolation_reason ? ` (${verify.isolation_reason})` : "") : "",
      verify.turn_seq !== run.turn_seq || verify.plan_revision !== run.plan_revision ? "for an earlier turn or plan" : "",
    ].filter(Boolean);
    const sandbox = isolated === true ? " in a sandbox" : isolated === false ? " outside a sandbox" : "";
    testsLine = `${status}${age ? " " + age : ""}${sandbox}` + (verify.workspace_complete === false ? ` (${markers.find(m => m.startsWith("workspace"))})` : "")
      + (markers.includes("for an earlier turn or plan") ? " (for an earlier turn or plan)" : "");
    tests = { verifyId: verify.verify_id, status: verify.status, exitCode: verify.exit_code, age, isolated, markers, line: testsLine };
  }
  const changes = run.changes;
  const prs = (changes?.pr_urls ?? []).map(url => ({ url, label: prLabel(url) }));
  let changesLine: string;
  if (prs.length) changesLine = `${prs.map(p => p.label).join(", ")} ${changes?.merged ? "merged" : "open"}`;
  else {
    const pending = (["unpushed", "uncommitted"] as const).filter(k => changes?.[k]).map(k => `${changes![k]} ${k}`);
    changesLine = "no PR recorded" + (pending.length ? ` (${pending.join(", ")} on ${run.branch})` : "");
  }
  const questions = [
    ...run.questions.filter(q => OPEN_QUESTION.has(q.status)).flatMap(q => q.items.map(i => i.text)),
    ...(run.interviews ?? []).filter(i => i.status === "open").flatMap(i => i.questions.map(q => q.question)),
  ];
  const reason = [judge?.summary, judge?.gap].filter(Boolean).join("\n\n") || run.reason_detail || "";
  const done = run.state === "completed" || run.state === "stopping";
  const decision = run.state === "awaiting_approval"
    ? { kind: "approval" as const, text: "Approving is your decision: it completes the task as you. It is not completion established by verification." }
    : done && run.state_reason === "approved" ? { kind: "approved" as const, text: "Approved by you: a human decision, not established by verification." }
    : done && run.state_reason === "judge_met" ? { kind: "verified" as const, text: "Completed by verification: the judge found every criterion met; no one approved it." }
    : null;
  const parts = [
    criteria.length ? `${met} of ${criteria.length} criteria met` + (judgedEarlierPlan ? " (judged against an earlier plan)" : "") : "no success criteria",
    testsLine, changesLine,
    questions.length ? `${questions.length} open question${questions.length === 1 ? "" : "s"}` : "no open questions",
  ];
  return { criteria, met, total: criteria.length, judgedEarlierPlan, tests, testsLine, prs,
    prState: prs.length ? (changes?.merged ? "merged" : "open") : null, changesLine, branch: run.branch,
    worktree: changes?.worktree || run.worktree, questions, reason, decision, readOnly: run.state !== "awaiting_approval",
    text: parts.join("; ") };
}

/** Edit criteria's body: the rows as edited (blank ones dropped), the verify choice when it changed, and the
 * revision the editor saw (POST /runs/{id}/criteria refuses a stale one). Null when nothing is left to save. */
export function criteriaBody(rows: { id?: string; text: string; kind?: "text" | "verify" }[], verifyId: string | null,
  current: string | null) {
  const criteria = rows.map(r => ({ ...(r.id ? { id: r.id } : {}), text: r.text.trim(), kind: r.kind ?? "text" })).filter(r => r.text);
  if (!criteria.length) return null;
  return { criteria, ...(verifyId && verifyId !== current ? { verify_id: verifyId } : {}) };
}

// The stop reasons an approval can override, in words for the timeline (the run's own text is reason_text).
const REASON_WORDS: Record<string, string> = { verify_infra: "verification could not run", verify_missing: "no verify command",
  verify_incomplete: "incomplete verification", turn_cap: "turn cap", wall_clock: "wall clock", judge_needs_you: "the judge asked for you",
  judge_unavailable: "no verdict", no_progress_gap: "the same gap repeated", pr_unknown: "pull request unknown",
  ci_timeout: "CI did not finish", ci_failed_again: "CI failed again", ci_unavailable: "CI unreadable" };

const VERIFY_TEXT: Record<string, string> = { running: "running", passed: "passed", failed: "failed", timed_out: "timed out",
  refused: "not run (refused)", uncertain: "result uncertain", stale: "stale: code changed during the run", canceled: "canceled",
  error: "error", superseded: "superseded" };
const VERDICT_TEXT: Record<string, string> = { met: "criteria met", not_met: "not met yet", needs_you: "needs you" };
const CI_ATTEMPT_TEXT: Record<string, string> = { passed: "passing", failed: "failing", pending: "running", requested: "running",
  absent: "not started", no_pr: "no pull request", unpushed: "not pushed", cancelled: "cancelled" };
export function attemptTitle(a: Attempt) {
  if (a.kind === "ci") return `GitHub CI${a.head_sha ? " on " + a.head_sha.slice(0, 7) : ""} · ${CI_ATTEMPT_TEXT[a.state ?? a.status] ?? a.status}`;
  if (infraAttempt(a)) return `Verification could not run · ${a.action || VERIFY_TEXT[a.status] || a.status}${a.on_demand ? " (on demand)" : ""}`;
  if (a.kind === "verify") return `Verification ${a.verify_id} · ${VERIFY_TEXT[a.status] ?? a.status}${a.on_demand ? " (on demand)" : ""}`;
  if (a.status === "done" && a.verdict) return "Judge · " + VERDICT_TEXT[a.verdict];
  if (a.status === "failed") return "Judge · no verdict (" + (a.non_verdict ?? "error") + ")";
  return "Judge · " + a.status;
}
export function attemptTone(a: Attempt): TimelineEntry["tone"] {
  if (a.kind === "ci") return a.status === "passed" ? "good" : a.status === "failed" ? "warn" : "plain";
  if (infraAttempt(a)) return "setup";
  if (a.kind === "verify") return a.status === "passed" ? "good" : a.status === "running" ? "plain" : "warn";
  return a.verdict === "met" ? "good" : a.verdict === "needs_you" || a.status === "failed" ? "attention" : "plain";
}

export function commandTitle(c: RunCommand) {
  const what = c.kind === "input" ? (c.mode === "steer" ? "Steer" : "Message") : c.kind === "spawn" ? "Start" : c.kind === "stop" ? "Stop"
    : c.kind === "answer" ? "Answer" : c.kind === "verify" ? "Verify" : c.kind === "run.reopen" ? "Reopen terminal" : c.kind;
  const state = c.outcome?.state ?? c.status;
  const shown: Record<string, string> = { queued: "queued", sent: "sent", acked: "accepted by remotea", accepted: "accepted by remotea",
    executed: "done", failed: "failed", rejected: "refused by remotea",
    uncertain: "delivery uncertain (remotea could not tell if it ran)", expired: "expired before remotea took it", canceled: "canceled" };
  return `${what} · ${shown[state] ?? state}`;
}
function commandTone(c: RunCommand): TimelineEntry["tone"] {
  const state = c.outcome?.state ?? c.status;
  return state === "executed" ? "good" : ["failed", "rejected", "expired"].includes(state) ? "warn" : state === "uncertain" ? "attention" : "plain";
}

/** A review round's outcome in words: "revise — 2 blocking, 3 minor", "approved", "timed out", "reviewing". */
export function reviewOutcome(r: Pick<PlanReviewRow, "status" | "verdict" | "via" | "counts">) {
  if (r.status === "spawning") return "starting";
  if (r.status === "reviewing") return "reviewing";
  if (r.status === "skipped") return "skipped";
  if (r.status === "failed") return r.via === "timeout" ? "timed out" : "failed";
  const counts = (["blocking", "major", "minor"] as const).filter(k => r.counts?.[k]).map(k => `${r.counts[k]} ${k}`).join(", ");
  const verdict = r.verdict === "approve" ? "approved" : "revise";
  return counts ? `${verdict} — ${counts}` : verdict;
}
export function reviewTitle(r: PlanReviewRow) {
  return `Review ${r.round} · ${modelLabel(r.harness, r.model)}: ${reviewOutcome(r)}`;
}
function reviewTone(r: PlanReviewRow): TimelineEntry["tone"] {
  if (r.status === "failed") return "warn";
  return r.status === "done" && r.verdict === "approve" ? "good" : "plain";
}
/** Each finding with the planner's answer to it (accepted, rejected or deferred, with its note), once it gave one. */
export function reviewFindings(r: Pick<PlanReviewRow, "findings" | "resolutions">) {
  const byId = new Map((r.resolutions ?? []).map(x => [x.finding_id, x]));
  return (r.findings ?? []).map(f => ({ ...f, resolution: byId.get(f.id) ?? null }));
}

const QUESTION_TEXT: Record<RunQuestion["status"], string> = {
  open: "waiting for you", submitted: "answer sent, waiting for the agent", accepted: "answer accepted",
  timed_out: "timed out here: answer in the terminal", failed: "could not be delivered", canceled: "canceled",
  answered_locally: "answered in the terminal", expired: "expired",
};

/** A settled verification's facts, each on its own: the exit code, whether it ran sandboxed (remotea PR #24) and
 * whether its fingerprint covered the whole workspace. "Tests passed" and "the check was isolated" are different
 * facts; an older host says nothing about the last two, so nothing is shown for them. */
export function attemptFacts(a: Attempt): Fact[] {
  if (a.kind !== "verify" || a.status === "running") return [];
  const facts: Fact[] = [];
  if (a.exit_code != null) facts.push({ key: "exit", label: `exit ${a.exit_code}`, tone: a.exit_code === 0 ? "ok" : "warn" });
  if (a.isolated === true) facts.push({ key: "sandbox", label: "isolated", tone: "ok" });
  else if (a.isolated === false) facts.push({ key: "sandbox", label: `not sandboxed (${a.isolation_reason || "the host did not say why"})`, tone: "warn" });
  if (a.workspace_complete === false) facts.push({ key: "workspace", tone: "warn",
    label: `workspace incomplete (${(a.workspace_reasons ?? []).join("; ") || "the host did not say what it missed"})` });
  else if (a.workspace_complete === true) facts.push({ key: "workspace", label: "complete workspace", tone: "ok" });
  return facts;
}

const EVIDENCE_TEXT: Record<VerificationFact["evidence"], string> = {
  fresh: "fresh", stale: "stale: an older turn, or the checkout changed", incomplete: "incomplete workspace", pending: "running",
};
// Past this, a command the host has not taken is worth a warning (the link drains commands at least every 30 s).
const SLOW_COMMAND_MS = 60_000;

/** The facts a decision rests on, each with its own age (E-S6): when the host was last seen (its lease), when the
 * last turn landed, how long the run has been in its state, the latest verification and how far it proves the
 * current turn, its workspace fingerprint and sandbox, and controls sent but not yet taken by the host or whose
 * delivery is uncertain. `host` is the full host row when the page has it (else the run's own `host`). Facts the
 * server did not send are left out. Pure: the drawer re-renders it on a clock. */
export function freshnessFacts(run: Run, host?: Pick<Host, "connected" | "last_seen_at"> | null, now = Date.now()): Fact[] {
  const facts: Fact[] = [];
  const h = host ?? run.host;
  if (h) {
    const seen = h.last_seen_at;
    if (h.connected) facts.push({ key: "host", label: seen ? `host seen ${ago(seen, now)}` : "host connected",
      tone: seen && now - new Date(seen).getTime() > 90_000 ? "warn" : "ok" });
    else facts.push({ key: "host", label: seen ? `host silent for ${elapsed(seen, now)}` : "host never seen", tone: "warn" });
  }
  if (run.last_turn_at) facts.push({ key: "turn", label: `last turn ${ago(run.last_turn_at, now)}`, tone: "plain" });
  else if (run.last_turn_at === null && run.started_at) facts.push({ key: "turn", label: "no turn yet", tone: "plain" });
  if (run.state_since) facts.push({ key: "state", label: `${runLabel(run.state).toLowerCase()} for ${elapsed(run.state_since, now)}`, tone: "plain" });
  const v = run.verification;
  if (v) {
    if (v.evidence === "pending") {
      const late = !!v.deadline_at && new Date(v.deadline_at).getTime() < now;
      const beside = v.alongside?.length ? ` · ${v.alongside.length} other run${v.alongside.length === 1 ? "" : "s"} verifying on this host` : "";
      facts.push({ key: "verify", label: `verify ${v.verify_id} running for ${elapsed(v.at, now)}${late ? " (past its deadline)" : ""}${beside}`, tone: late ? "warn" : "plain" });
    } else {
      facts.push({ key: "verify", label: `verify ${v.verify_id} ${VERIFY_TEXT[v.status] ?? v.status} ${ago(v.at, now)} · ${EVIDENCE_TEXT[v.evidence]}`,
        tone: v.evidence === "fresh" && v.status === "passed" ? "ok" : "warn" });
      if (v.workspace_complete != null) facts.push({ key: "workspace", tone: v.workspace_complete ? "plain" : "warn",
        label: `workspace fingerprint ${ago(v.at, now)}` + (v.workspace_complete ? "" : ` · incomplete (${(v.workspace_reasons ?? []).join("; ") || "the host did not say what it missed"})`) });
      if (v.isolated === false) facts.push({ key: "sandbox", label: `not sandboxed (${v.isolation_reason || "the host did not say why"})`, tone: "warn" });
      else if (v.isolated === true) facts.push({ key: "sandbox", label: "sandboxed", tone: "ok" });
    }
  }
  for (const [n, c] of (run.pending_controls ?? []).entries()) {
    const what = c.kind === "input" ? (c.mode === "steer" ? "steer" : "message") : c.kind === "run.reopen" ? "reopen terminal" : c.kind;
    facts.push(c.status === "uncertain"
      ? { key: "control:" + n, label: `${what} ${ago(c.at, now)}: delivery uncertain`, tone: "warn" }
      : { key: "control:" + n, label: `${what} sent ${ago(c.at, now)}, not taken by remotea yet`,
        tone: now - new Date(c.at).getTime() > SLOW_COMMAND_MS ? "warn" : "plain" });
  }
  return facts;
}
/** The few freshness facts that fit a run row (RunsPanel RunRow), as compact chips: the host's lease ("host seen 2m
 * ago", "host silent for 5m"), then only what changes how far the row can be trusted: a verification that is stale,
 * ran on an incomplete workspace or is past its deadline, and controls whose delivery is uncertain. Each chip's title
 * carries the full fact. Settled runs get none. */
export function rowFreshness(run: Run, host?: Pick<Host, "connected" | "last_seen_at"> | null, now = Date.now()): Fact[] {
  if (isSettled(run)) return [];
  const facts = freshnessFacts(run, host, now);
  const out = facts.filter(f => f.key === "host");
  const v = run.verification, verify = facts.find(f => f.key === "verify");
  const short = v?.evidence === "stale" ? "stale" : v?.evidence === "incomplete" ? "workspace incomplete"
    : v?.evidence === "pending" && verify?.tone === "warn" ? "verify late" : "";
  if (verify && short) out.push({ key: "verify", label: short, tone: "warn", title: verify.label });
  const uncertain = facts.filter(f => f.key.startsWith("control:") && f.label.endsWith("delivery uncertain"));
  if (uncertain.length) out.push({ key: "control", label: "delivery uncertain", tone: "warn", title: uncertain.map(f => f.label).join("; ") });
  return out;
}

/** The facts an approval rests on: the verification, its workspace and sandbox, the host, and anything uncertain. */
export const APPROVAL_FACTS = (f: Fact) => ["verify", "workspace", "sandbox", "host"].includes(f.key) || f.key.startsWith("control:");

/** Why Eridani sent a text it wrote itself: the `kind` on a "sent" history entry (docs/AGENT_CONTROL.md, "Messages
 * Eridani sends to the agent"). Kinds not listed here (an answer to the agent's question) keep the plain title. */
export const SENT_REASON: Record<string, string> = {
  execute: "plan frozen, start work", gap: "judge gap", replan: "re-plan", verify_set: "verify command set",
  interview_answers: "your interview answers", merged: "pull request merged", integrated: "sub-task pull requests merged",
  plan_critique: "review sent to the planner", handoff: "plan handed to the worker",
  ci_failed: "CI failed on the pull request", ci_push: "push for CI",
};

/** Title of a timeline entry for a message typed in the terminal (not sent from this page). */
export const TYPED_TITLE = "You, in the terminal";

// A clipped copy counts as the same text only once this many characters agree (short texts must match whole).
const PREFIX_MATCH = 200;
const normal = (text: string) => text.replace(/[…]+\s*$/u, "").replace(/\s+/gu, " ").trim();
/** Whether two copies of a text sent to the agent are the same message: equal after whitespace normalisation, or one
 * a long prefix of the other. Each side clips on its own (the host's prompt at 4,000 bytes, the "sent" entry at
 * 2,000 characters, a turn's `prompt` at 500), so a long Eridani text never matched exactly and showed twice. */
export function sameText(a: string, b: string) {
  const x = normal(a), y = normal(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= PREFIX_MATCH && long.startsWith(short);
}

/** One time-ordered timeline: final responses per turn, commands with their outcomes, questions and state changes. */
export function timeline(run: RunDetail): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  // A text that left for the agent appears once: the "sent" history entry says who sent it, so the matching
  // input command (same text) is skipped unless it failed, where its outcome is the news.
  const sentTexts = run.history.filter(h => h.event === "sent" && h.text).map(h => h.text as string);
  const sent = { has: (text: string) => sentTexts.some(s => sameText(s, text)) };
  for (const t of run.turns) {
    // The message typed in the terminal: its own row when the host sent it as the turn started, otherwise the
    // assistant turn's `prompt` (older hosts, so only once the turn ended). A text Eridani itself sent is already
    // a "Sent by" entry and is not repeated, even when either copy was clipped (sameText).
    if (t.role === "user") {
      if (!sent.has(t.text)) entries.push({ id: "turn:" + t.id, at: t.at, kind: "command", title: TYPED_TITLE, detail: t.text, tone: "plain", who: "you" });
      continue;
    }
    if (t.prompt && !sent.has(t.prompt)) entries.push({ id: "prompt:" + t.id, at: t.at, kind: "command", title: TYPED_TITLE, detail: t.prompt, tone: "plain", who: "you" });
    entries.push({ id: "turn:" + t.id, at: t.at, kind: "turn", title: `Turn ${t.seq}`, detail: t.text, tone: "plain", who: "agent",
      turn: { id: t.id, clipped: t.clipped, truncated: t.truncated } });
  }
  for (const c of run.commands) {
    const state = c.outcome?.state ?? c.status;
    if (c.kind === "input" && c.text && sent.has(c.text) && !["failed", "rejected", "expired", "uncertain"].includes(state)) continue;
    entries.push({ id: "command:" + c.id, at: c.created_at, kind: "command", title: commandTitle(c), detail: c.kind === "input" && sent.has(c.text ?? "") ? c.outcome?.detail ?? "" : c.text ?? c.outcome?.detail ?? "",
      tone: commandTone(c), who: "eridani" });
  }
  for (const q of run.questions) entries.push({ id: "question:" + q.id, at: q.created_at, kind: "question", title: "Question · " + QUESTION_TEXT[q.status],
    detail: q.items.map(i => i.text).join(" / "), tone: q.status === "open" || q.status === "timed_out" ? "attention" : q.status === "accepted" ? "good" : "plain", who: "agent" });
  for (const a of run.attempts ?? []) entries.push({ id: "attempt:" + a.id, at: a.updated_at, kind: "attempt", title: attemptTitle(a),
    detail: a.kind === "judge" ? (a.verdict === "met" ? a.summary ?? "" : a.gap ?? "")
      : a.kind === "ci" ? (a.status === "failed" ? "Failed: " + ((a.failed ?? []).map(f => f.name).join(", ") || "a check") : "")
      : (a.status === "failed" ? a.tail ?? "" : ""), tone: attemptTone(a), who: "eridani",
    ...(attemptFacts(a).length ? { facts: attemptFacts(a) } : {}) });
  for (const i of run.interviews ?? []) entries.push({ id: "interview:" + i.id, at: i.created_at, kind: "question", title: "Interview · " + (i.status === "open" ? "waiting for you" : i.status),
    detail: i.questions.map(q => q.question).join(" / "), tone: i.status === "open" ? "attention" : "plain", who: "agent" });
  // Hyperplan: one entry per review round, placed where it ended (its critique went to the planner then).
  for (const r of run.reviews ?? []) entries.push({ id: "review:" + r.id, at: r.finished_at ?? r.started_at ?? r.created_at, kind: "plan",
    title: reviewTitle(r), detail: r.summary, tone: reviewTone(r), who: "agent", review: r });
  // The planner's submissions are numbered drafts until the handoff; a re-plan after it is the worker's.
  const handedAt = run.roles ? run.history.findIndex(h => h.event === "handoff") : -1;
  let drafts = 0;
  const blocked = new Set<string>();
  // History is never paged (and only grows), so its index is a stable id.
  for (const [n, h] of run.history.entries()) {
    const id = "history:" + n;
    if (h.event === "sent" && h.text) {
      // Every text sent to the agent, with who sent it (stage F): you on this page, Dani after your confirmation,
      // or Eridani itself (interview answers as the planning prompt, the judge's gap).
      // A text Eridani wrote carries the `kind` that triggered it (run_coordinator.say), even when your action caused it.
      const reason = h.kind ? SENT_REASON[h.kind] : undefined;
      if (reason) {
        entries.push({ id, at: h.at, kind: "command", title: "Sent by Eridani · " + reason, detail: h.text, tone: "plain", who: "eridani" });
        continue;
      }
      const confirmed = !!h.actor?.reason?.startsWith("confirmed:");
      const human = h.actor?.kind === "human";
      const who = confirmed ? (human ? "Dani, confirmed by you" : "Dani, after your yes") : human ? "you" : ["run_judge", "eridani"].includes(h.actor?.kind ?? "") ? "Eridani" : h.actor?.kind ?? "";
      entries.push({ id, at: h.at, kind: "command", title: "Sent by " + who, detail: h.text, tone: "plain", who: human && !confirmed ? "you" : "eridani" });
      continue;
    }
    if (h.event === "plan_submitted") {
      const draft = run.roles && (handedAt < 0 || n < handedAt) ? ++drafts : 0;
      entries.push({ id, at: h.at, kind: "plan", title: draft ? `Draft ${draft} · ${modelLabel(run.roles!.planner.harness, run.roles!.planner.model)}`
        : `Plan submitted · revision ${h.plan_revision ?? ""}`.trim(),
        detail: h.proposals ? h.proposals + " — waiting for your review." : "", tone: h.proposals ? "attention" : "plain", who: "agent" });
      continue;
    }
    if (h.event === "handoff") {
      entries.push({ id, at: h.at, kind: "state", title: `Handed to ${modelLabel(h.harness ?? "", h.model ?? "")}`, detail: "", tone: "plain", who: "eridani" });
      continue;
    }
    if (h.event === "plan_approved" || h.event === "plan_revise") {
      entries.push({ id, at: h.at, kind: "plan", title: h.event === "plan_approved" ? "Final plan approved by you" : "Final plan sent back to the planner by you",
        detail: "", tone: h.event === "plan_approved" ? "good" : "plain", who: "you" });
      continue;
    }
    if (h.event === "review_blocked" || h.event === "handoff_blocked") {
      // Retried with backoff: the first refusal says it, the retries add nothing.
      const key = h.event + (h.round ?? "");
      if (!blocked.has(key)) entries.push({ id, at: h.at, kind: "state", tone: "warn", who: "eridani", detail: h.detail ?? "",
        title: (h.event === "review_blocked" ? `Review ${h.round ?? ""} waiting` : "Handoff waiting") + ": the host is at its run limit; retrying" });
      blocked.add(key);
      continue;
    }
    if (h.event === "merged_pr" || h.event === "branch_updated" || h.event === "merge_refused" || h.event === "update_refused") {
      // Merge from Eridani (run_merge.py): the merge, an update of the branch with its base, or GitHub's refusal.
      const title = h.event === "merged_pr" ? `Merged PR${h.number ? " #" + h.number : ""} into ${h.base || "main"}`
        : h.event === "branch_updated" ? "Branch updated with its base; CI runs again"
        : `GitHub refused the ${h.event === "merge_refused" ? "merge" : "update"}`;
      entries.push({ id, at: h.at, kind: "state", title, tone: h.event === "merged_pr" ? "good" : h.event === "branch_updated" ? "plain" : "warn",
        detail: h.event === "branch_updated" ? (h.new_head_sha ? "New head " + h.new_head_sha.slice(0, 7) : "") : h.reason ?? "", who: "eridani" });
      continue;
    }
    if (h.event === "restarted") {
      entries.push(restartedEntry(id, h));
      continue;
    }
    if (h.event === "approve_override") {
      entries.push({ id, at: h.at, kind: "state", title: "Approved by you without the completion policy's evidence",
        detail: [h.reason ? (REASON_WORDS[h.reason] ?? h.reason) : "", h.note ?? ""].filter(Boolean).join(" · "), tone: "attention", who: "you" });
      continue;
    }
    if (h.event === "plan_reviewed") {
      const accepted = (h.accepted ?? []).join(", "), kept = (h.kept ?? []).join(", ");
      entries.push({ id, at: h.at, kind: "plan", title: `Plan reviewed by you · revision ${h.plan_revision ?? ""}`.trim(),
        detail: [accepted ? "accepted " + accepted : "", kept ? "kept " + kept : ""].filter(Boolean).join(" · "), tone: "good", who: "you" });
      continue;
    }
    if (!h.to) continue;
    entries.push({ id, at: h.at, kind: "state", title: runLabel(h.to as RunState), detail: [h.actor?.kind === "human" ? "by you" : "", h.detail ?? ""].filter(Boolean).join(" · "),
      tone: h.to === "needs_you" ? "attention" : h.to === "completed" ? "good" : ["failed", "stopped"].includes(h.to) ? "warn" : "plain", who: "eridani" });
  }
  return entries.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

/** A `restarted` note: on the new run, where it came from (and whether the host resumed the conversation); on the
 * finished run, that it continues as a new run. `text` is the start of the owner's note. */
function restartedEntry(id: string, h: HistoryEntry): TimelineEntry {
  const mode = h.mode === "pilot" ? "Pilot it myself" : "Plan it";
  const resumed = h.resumed === true ? "Resumed the earlier conversation" : h.resumed === false ? "Fresh conversation" : "";
  return { id, at: h.at, kind: "state", tone: "plain", who: "you",
    title: (h.restarted_as ? "Restarted as a new run by you" : "Restarted from an earlier run by you") + " · " + mode,
    detail: [h.text ?? "", h.restarted_as ? "" : resumed].filter(Boolean).join(" · ") };
}

// ---------------------------------------------------------------- older pages of the timeline (E-N5)

const time = (value: string) => new Date(value).getTime();
function union<T extends { id: string }>(newer: T[], older: T[], order: (a: T, b: T) => number) {
  const byId = new Map<string, T>();
  for (const item of older) byId.set(item.id, item);
  for (const item of newer) byId.set(item.id, item);  // A row in both pages: the newer copy wins (its outcome may have moved on).
  return [...byId.values()].sort(order);
}

/** The run with an older page of turns and commands folded in: one row per id, ordered by time, and everything else
 * (state, plan, history, questions) from `current`. `more` becomes the oldest page's, so the next Load earlier asks
 * for the page after it. A page for another run changes nothing. Offsets count from the newest row, so turns that
 * arrived since the first load make the older page overlap what is shown; the overlap is deduplicated, never lost. */
export function mergeDetail(current: RunDetail, older: RunDetail): RunDetail {
  if (older.id !== current.id) return current;
  const turns = union(current.turns, older.turns, (a, b) => time(a.at) - time(b.at) || a.seq - b.seq);
  const commands = union(current.commands, older.commands, (a, b) => time(a.created_at) - time(b.created_at));
  const more = !older.more ? current.more : !current.more || older.more.offset >= current.more.offset ? older.more : current.more;
  return { ...current, turns, commands, more };
}

/** The offset of the next older page, or null when nothing older remains. */
export function nextOffset(run: Pick<RunDetail, "more">): number | null {
  const more = run.more;
  return more && (more.turns || more.commands) ? more.offset + more.limit : null;
}

/** The Paged out line beside Load earlier: how many older rows remain when the server counted them. */
export function earlierLine(more: DetailPage | undefined): string | null {
  if (!more || !(more.turns || more.commands)) return null;
  const left = more.remaining;
  if (!left || !(left.turns || left.commands)) return "Older turns and commands are not shown yet";
  const part = (n: number, one: string) => `${n} older ${one}${n === 1 ? "" : "s"}`;
  return [left.turns ? part(left.turns, "turn") : "", left.commands ? part(left.commands, "command") : ""].filter(Boolean).join(" and ")
    + " not shown yet";
}

/** Where the reader is before a page is merged: the first entry whose bottom is below the top of the log, and how far
 * its top sits from that edge (negative when it is partly scrolled off). Rows are in timeline order. */
export function scrollAnchor(rows: { id: string; top: number; bottom: number }[], viewTop: number): { id: string; offset: number } | null {
  const row = rows.find(r => r.bottom > viewTop);
  return row ? { id: row.id, offset: row.top - viewTop } : null;
}

/** The scrollTop that puts the anchored entry back where it was, given where its top sits now relative to the log's top. */
export function anchoredScrollTop(scrollTop: number, anchor: { offset: number }, nowOffset: number) {
  return scrollTop + nowOffset - anchor.offset;
}
