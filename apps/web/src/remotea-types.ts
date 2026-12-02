import type { RunDecision } from "./RunWorkflow";

// Shared types and static model catalog for the remotea page and run drawer.

export type LiveState = { state: string; since: string | null; host_id: string | null; reason: string };
export type DoctorItem = { id: string; level: "warn" | "fail"; summary: string; fix?: string };
/** `remotea doctor`'s summary as Eridani keeps it: when the host computed it (`at`), when Eridani received it, the
 * counts over every check, and the warn/fail lines (fails first, at most 40; `truncated` when some were left out). */
export type DoctorSummary = { at: string; received_at?: string | null; ok: number; warn: number; fail: number; items: DoctorItem[]; truncated?: boolean };

export type Host = {
  id: string; name: string; machine: string; connected: boolean; last_seen_at: string | null;
  conn_epoch: number; caps: string[]; harnesses: Record<string, unknown>; proto: number; status?: "ok" | "degraded";
  /** remotea's own version from hello; `update` when it trails the latest release by more than one (older Eridani: absent). */
  version?: string | null; update?: { latest: string; url: string | null } | null;
  /** Build identity from hello (remotea PR #18): the commit (40 hex or "unknown"), its short form, uncommitted
   * changes, the caps shape and the hook helper's hash. Null when the host did not say. */
  build_sha?: string | null; build?: string | null; build_dirty?: boolean | null; caps_version?: number | null; hook_version?: string | null;
  /** Set only while the host's journal or outbox is degraded (remotea PR #15): it refuses effectful commands. */
  degraded_reason?: string | null;
  /** The host's own self-check (`remotea doctor`, S-Q1); null when it sent none (older remotea), absent from older Eridani. */
  doctor?: DoctorSummary | null;
};

export type Turn = {
  id: string; seq: number; text: string; length: number; clipped: boolean; truncated: boolean;
  generation: number; source: string; at: string;
};
export type SessionOrigin = "run" | "remotea" | "other";
export type RemoteaSession = {
  id: string; tool_label: string; title: string; repo: string; branch: string; cwd: string;
  live_state: LiveState | null; host: { id: string; name: string; connected: boolean } | null;
  last_turn: Turn | null; filed: { record_title: string | null };
  /** Where it came from (older Eridani: absent): an Eridani run started it, it was opened in remotea by hand, or it
   * is a chat the collector found outside remotea (only when the host's collector scope is "all"). `run` is the run that owns it. */
  origin?: SessionOrigin; run?: { id: string; state: string; origin: "task" | "session"; task_id: string; dismissed: boolean } | null;
};
export type RemoteaStatus = {
  enabled: boolean; key: { id: string; prefix: string; expires_at: string; last_used_at: string | null } | null;
  hosts: Host[]; link_url: string; connect_command: string; token?: string | null; auto_complete?: boolean; auto_merge?: boolean; quiet_bypass?: boolean; planner_model?: string;
  /** The MCP key the last setup code carried (prefix and expiry only); `setup_code` is in a minting response only. */
  mcp_key?: { id: string; prefix: string; expires_at: string; last_used_at: string | null } | null;
  setup_command?: string; setup_code?: string | null;
};
export type Parity = {
  total: number; matched: number; missing: number; mismatched: number; clean: boolean;
  fields: Record<string, number>; first_report_at: string | null; last_report_at: string | null;
  recent: { tool: string; session_id: string; missing: boolean; diff: Record<string, { stored: string; reported: string }>; updated_at: string }[];
  /** Stage E: consecutive clean parity days (no session differed) ending today or yesterday. */
  cutover?: { ready: boolean; streak: number; needed: number;
    days: { day: string; reports: number; matched?: number; mismatched?: number; missing?: number; clean: boolean }[] };
};

export type RunState =
  | "queued" | "spawning" | "interviewing" | "planning" | "executing" | "waiting_answer" | "verifying" | "judging"
  | "needs_you" | "awaiting_integration" | "awaiting_approval" | "awaiting_ci" | "stopping" | "replanning"
  | "plan_reviewing" | "handing_off"
  | "completed" | "stopped" | "capped" | "failed";

export type RoleSpec = { harness: string; model: string; effort?: string; permission_profile?: string };
export type RunRoles = { planner: RoleSpec; reviewer: RoleSpec | null; worker: RoleSpec | null; rounds: number; approve_final: boolean };
export type RunActor = RoleSpec & { role: "agent" | "planner" | "reviewer" | "worker"; round?: number; rounds?: number };
export type ReviewFinding = { id: string; severity: "blocking" | "major" | "minor"; area: string; issue: string; suggestion: string };
export type ReviewResolution = { finding_id: string; decision: "accepted" | "rejected" | "deferred"; note: string };
/** One review round (`agent_plan_reviews`): a fresh reviewer's verdict on one plan revision, and the planner's
 * resolution of each finding (filled by its next submit_plan). */
export type PlanReviewRow = RoleSpec & {
  id: string; round: number; plan_revision: number; attempt: number;
  status: "spawning" | "reviewing" | "done" | "failed" | "skipped"; verdict: "approve" | "revise" | null;
  via: "tool" | "turn" | "timeout" | "failed" | ""; findings: ReviewFinding[]; questions: string[]; summary: string;
  resolutions: ReviewResolution[]; counts: { blocking: number; major: number; minor: number };
  started_at: string | null; finished_at: string | null; created_at: string;
};
export type AttentionDetail = { reason: string; headline: string; action: string; detail: string; last_output: string[] };
/** The run's latest verification as a decision fact (agent_control.verification_fact). `evidence`: `fresh` (this
 * turn, an unchanged workspace), `stale` (an older turn, or the checkout changed around it), `incomplete` (remotea's
 * fingerprint missed part of the workspace), `pending` (still running). */
export type VerificationFact = {
  verify_id: string; status: string; at: string; evidence: "fresh" | "stale" | "incomplete" | "pending"; turn_seq?: number;
  isolated?: boolean | null; isolation_reason?: string | null; workspace_complete?: boolean | null; workspace_reasons?: string[];
  deadline_at?: string | null;
  /** While running: other runs verifying on the same host at once (no queue; they share the machine). */
  alongside?: string[];
};
/** One GitHub check on the PR head; `bucket` is gh's own (pass, fail, pending, skipping, cancel). */
export type CiCheck = { name: string; bucket: "pass" | "fail" | "pending" | "skipping" | "cancel"; state?: string; link: string | null; workflow?: string };
/** The run's CI (agent_control.public_run `ci`). `state`: passed and failed are terminal; requested (asked, no answer
 * yet), pending, absent (no checks yet), no_pr, unpushed and cancelled keep an awaiting_ci run waiting. `since` and
 * `wait_until` are set while the run is awaiting CI; `current`: the record is for the run's current turn. */
export type RunCi = {
  state: "requested" | "passed" | "failed" | "pending" | "absent" | "no_pr" | "unpushed" | "cancelled" | null;
  current: boolean; attempt_id: string | null; source: "github_ci"; head_sha: string | null; pr_url: string | null;
  run_url: string | null; checks: CiCheck[]; failed: { name: string; link: string | null }[]; log: string[];
  checked_at: string | null; since: string | null; wait_until: string | null; error: string | null;
};
/** The merge panel's facts (run_merge.public): the server decides; the panel only shows it. */
export type RunMerge = {
  status: "merged" | "closed" | "merging" | "updating" | "unknown" | "no_pr" | "working" | "host" | "waiting_ci"
    | "ci_failed" | "draft" | "conflicts" | "behind" | "unpushed" | "blocked" | "ready";
  detail: string; can_merge: boolean; can_update: boolean;
  pr: { number: number; url: string | null; base: string; head_sha: string; state: string } | null;
  ci: string | null; checked_at: string | null;
  op: { kind?: string; state?: string; reason?: string; message?: string; at?: string; head_sha?: string;
    new_head_sha?: string; number?: number; base?: string; merge_commit?: string; worktree_synced?: boolean } | null;
};
/** A command whose effect is not known yet: `pending` (the host has not taken it) or `uncertain` (it could not tell). */
export type PendingCommand = { kind: string; status: "pending" | "uncertain"; mode?: string | null; at: string };
export type MigrationTarget = {
  host_id: string; host_name: string; host_target: string; configured: boolean; source: "eridani" | "host" | null;
  dir: string | null; pattern: string | null; host_dir: string | null; head: number | null; override: number | null;
  last_reserved: number | null; next: number | null; reported_at: string | null;
};
export type MigrationDraft = { dir: string; pattern: string; override: string };
export type RunBase = {
  sha: string; ref: string; branch: string; fetch?: { ok: boolean; error?: string } | null;
  behind?: number | null; behind_ref?: string | null; as_of?: string | null; live?: boolean;
};
export type LinearOutcome = { status: string; code?: string | null; message?: string | null; url?: string | null; reconciled?: boolean | null };

export type TargetLaunch = { ready: boolean; version: string | null; error?: string };
export type VerifyStatus = { id: string; ready: boolean; reason?: string; timeout?: number;
  isolated?: boolean; isolation?: "bwrap" | "none"; isolation_reason?: string };
export type TargetMcp = { configured: boolean; reason?: string };
/** remotea S-Q3: the target's template check (repository, worktree root, base, launch, prepare steps, disk), fails
 * first. A target that is not ready is advertised with no harnesses and its spawns are rejected `target_not_ready`. */
export type TemplateProblem = { check: string; level: "fail" | "warn"; reason: string };
export type TargetTemplate = { ready: boolean; problems?: TemplateProblem[] };
type TargetFacts = { enabled?: string[] | null; launch?: Partial<Record<string, TargetLaunch>> | null;
  verify_status?: VerifyStatus[] | null; mcp?: TargetMcp | null;
  /** S-Q3 (absent from an older host or Eridani): the template check and the preparation step ids. */
  template?: TargetTemplate | null; prepare?: string[] | null };

export type Run = {
  automation?: { held: boolean; revision: number; reason: "direct_message" | null; held_at: string | null; releasing: boolean; recovery?: "worker_starting" | null };
  direct_supported?: boolean;
  live_messages?: { run_id: string; generation: number; surf: string; incarnation: number; session_id: string; turn_id: string | null; message_id: string; sequence: number; at: string; kind: "commentary" | "response"; text: string; complete: boolean; truncated: boolean }[];
  message_deliveries?: { action_id: string; op_id: string; text: string; status: string; stage: "saved" | "handed_to_harness" | "provider_acknowledged" | "uncertain" }[];
  execution_mode?: "managed" | "legacy"; controller?: "terminal" | "eridani"; terminal_exited?: boolean;
  operator_paused?: boolean;
  pause_reason?: "permission_denied" | "receipt_uncertain" | null;
  coordination_failure?: { code?: string; outcome?: string; recovering?: boolean; request_id?: string };
  host_attention?: { kind: string; tool?: string; reason?: string; action?: unknown; question_id?: string } | null;
  stage?: string; attention?: "none" | "decision" | "paused" | "error"; connectivity?: "online" | "offline"; paused?: boolean;
  activity?: { kind: string; label?: string; at: string } | null; decisions?: RunDecision[];
  id: string; task: { id: string; title: string; status: string } | null; state: RunState; state_revision: number;
  state_reason: string; reason_text: string; state_since: string; generation: number; plan_revision: number;
  tool: string; model: string; branch: string; base_branch: string; worktree: string; effective_permission_mode: string;
  turn_count: number; turn_cap: number; started_at: string | null; finished_at: string | null;
  stop_requested_at: string | null; stop_mode: string; surf: string;
  host: { id: string; name: string; connected: boolean; degraded_reason?: string | null;
    /** The host's lease, renewed every 30 s while connected (older Eridani: absent). */
    last_seen_at?: string | null } | null; structured_answers: boolean;
  /** Whether the agent was spawned with Eridani's MCP tools (spawn outcome; null when the host did not say). */
  mcp?: TargetMcp | null;
  /** Freshness facts kept apart (E-S6; older Eridani: absent): when the last turn landed, the latest verification
   * and how far it proves the current turn, and controls the host has not taken yet or whose delivery is uncertain. */
  last_turn_at?: string | null; verification?: VerificationFact | null; pending_controls?: PendingCommand[];
  /** GitHub CI on the pull request head, the final verification after a quick local check (run_ci.py; older
   * Eridani: absent). Null when the run has no CI record and is not awaiting CI. */
  ci?: RunCi | null;
  /** Merge from Eridani (run_merge.py; older Eridani: absent): whether the pull request can be merged or updated now. */
  merge?: RunMerge | null;
  /** What the agent's own session reported as failed, while it stands (run_trouble.py; older Eridani: absent). */
  trouble?: { kind: "rate_limited" | "auth_expired" | "errored"; detail: string; at?: string | null } | null;
  /** The run moved to another model because its own could not go on (run_trouble.py). */
  model_fallback?: { from: string | null; to: string; why: string; at?: string | null } | null;
  /** Auto-merge (run_merge.py, phase 1b): the run's toggle; offered only with a verify entry or CI. */
  auto_merge?: { enabled: boolean; available: boolean; why: string | null; tries: number; active: boolean } | null;
  /** Reopen terminal (run_reopen.py; older Eridani: absent): resume the run's exited agent in place. `pending` while the
   * host has not answered; `why` says what stands in the way (null when available, or when the agent has not exited). */
  reopen?: { available: boolean; pending: boolean; why: string | null } | null;
  plan_pending?: boolean; turn_seq?: number; integration?: { task_id: string; reason: string; branch?: string }[];
  /** Freestyle: you talk to the agent directly; turns are recorded but not verified, judged or capped. */
  freestyle?: boolean;
  /** How it started: Run on a task, or New session on the remotea page (older Eridani: absent, a task run). */
  origin?: "task" | "session";
  /** When the owner dismissed it from the remotea page. */
  dismissed_at?: string | null;
  /** Restart run (run_restart.py; older Eridani: absent): whether this finished run can continue as a new linked run
   * (`why` is null when it can, and for a run that has not finished), the run it continues and the run continuing it. */
  restart?: { available: boolean; why: string | null } | null;
  restarted_from?: { id: string; state: RunState; finished_at: string | null; mode?: "plan" | "pilot" | null; resumed?: boolean | null } | null;
  restarted_as?: { id: string; state: RunState } | null;
  /** The full text behind the current state (the judge's notes, the proposal summary); reason_text is the one-liner. */
  reason_detail?: string;
  /** Why the run stopped for you, structured (run_attention.py): what happened, what to do, the last output lines.
   * Present on needs_you and capped runs; null otherwise (older Eridani: absent). */
  attention_detail?: AttentionDetail | null;
  completion_policy?: "code_ready" | "pr_open" | "pr_merged" | string;
  /** Direction check (run_direction.py): the agent's brief, the owner's one answer, and whether it is still open. */
  direction?: { brief: { reading: string; approach: string; leaves_alone: string; questions: string[] } | null;
    answer: string | null; answered_at: string | null; accepted_at: string | null; open: boolean } | null;
  /** Brainstorm (run_brainstorm.py): the run opened as a conversation; `open` until the owner says "plan it". */
  /** Ideate (run_ideas.py): the ideas read from the agent's messages; `task_id` once the owner made one a task. */
  ideas?: { state: "reading" | "ready" | "unavailable" | null; read_seq: number | null;
    items: { id: string; title: string; summary: string; why: string; size: "small" | "medium" | "large" | "unknown"; task_id?: string }[] } | null;
  brainstorm?: { open: boolean; kind?: "brainstorm" | "ideate"; turns: number; started_at: string | null; ended_at: string | null; ended_by: string | null } | null;
  /** Compound (run_learnings.py): what this run wrote down for later runs in its repository; `state` null until looked at. */
  learning?: { state: "kept" | "confirmed" | "none" | "unavailable" | null;
    entry: { id: string; kind: string; title: string; applies_when: string; learning: string; confirmations: number } | null } | null;
  /** Started by auto-start, not by the owner. */
  auto_started?: boolean;
  /** What the run's worktree is based on; behind is live from the host's worktrees report when `live`. Null: older host. */
  base?: RunBase | null;
  linear?: Partial<Record<"in_progress" | "in_review" | "done" | "comment", LinearOutcome>>;
  /** One plain-language line on what the agent is doing now, written by a small model (run_summaries.py); "" until
   * the first one. summary_stale: something newer landed (a turn, a question, a verdict) and a fresh line is due. */
  summary?: string; summary_at?: string | null; summary_stale?: boolean;
  session: { id: string; state: string; since: string | null } | null; created_at: string;
  /** Hyperplan (docs/AGENT_CONTROL.md, "Hyperplan and roles"; older Eridani: absent). Null `roles` is a classic run;
   * `reviews` are the rounds so far ([] for a classic run); `actor` is who acts on the run now; `handoff` is set
   * once the plan went to a separate worker. */
  roles?: RunRoles | null; plan_round?: number; reviews?: PlanReviewRow[]; actor?: RunActor | null;
  handoff?: { attempt: number; at: string; done?: boolean; attached_at?: string; planner: RoleSpec; worker: RoleSpec;
    retry_at?: string; blocked_since?: string; retries?: number } | null;
};

export type QuestionItem = { id: string; text: string; header?: string; choices?: { id: string; label: string; description?: string }[]; multi?: boolean };
export type RunQuestion = {
  kind?: string; action?: { tool: string; input: unknown; cwd: string; permissions?: unknown; digest?: string };
  id: string; question_id: string; run_id: string | null; generation: number; items: QuestionItem[];
  status: "open" | "submitted" | "accepted" | "timed_out" | "failed" | "canceled" | "answered_locally" | "expired";
  answers: unknown; answered_via: string; remote_answerable: boolean; hold_until: string | null; detail: string;
  created_at: string; resolved_at: string | null;
};
export type RunCommand = {
  id: string; op_id: string; kind: string; status: string; generation: number; mode: string | null; text: string | null;
  outcome: { state?: string; detail?: string } | null; created_at: string; updated_at: string;
};
export type HistoryEntry = { at: string; from?: string; to?: string; reason?: string; detail?: string; event?: string;
  kind?: string; state?: string; actor?: { kind: string; reason?: string }; text?: string;
  plan_revision?: number; proposals?: string; accepted?: string[]; kept?: string[];
  /** Hyperplan events: `review_blocked` (round), `handoff` (the worker's harness and model). */
  round?: number; harness?: string; model?: string;
  /** `approve_override`: the approver's note (the reason they accepted the work without the policy's evidence). */
  note?: string;
  /** `restarted` (Restart run): the mode, the linked run on either side, and whether the host resumed the conversation. */
  mode?: string; restarted_from?: string; restarted_as?: string; resumed?: boolean;
  /** Merge from Eridani: `merged_pr` (number, base), `branch_updated` (new_head_sha), `merge_refused`/`update_refused`. */
  number?: number; base?: string; new_head_sha?: string | null };
export type InterviewQuestion = { id: string; question: string; header?: string; options: { label: string; description?: string }[];
  multi: boolean; free_text: boolean };
export type Interview = { id: string; run_id: string; generation: number; questions: InterviewQuestion[];
  answers: Record<string, string | string[]>; status: "open" | "answered" | "superseded"; answered_at: string | null; created_at: string };
export type Criterion = { id: string; text: string; kind?: "text" | "verify"; verify_id?: string };
export type CriterionVerdict = { id: string; status: "met" | "not_met" | "unclear"; evidence: string };
export type VerifyCategory = "tests_failed" | "infra_missing_binary" | "infra_missing_dependency" | "infra_database"
  | "infra_timeout" | "infra_refused" | "infra_uncertain";
export type Attempt = {
  id: string; kind: "verify" | "judge" | "ci"; status: string; generation: number; turn_seq: number; plan_revision: number;
  verify_id: string; initiator: string; verdict: "met" | "not_met" | "needs_you" | null; gap: string | null; summary: string | null;
  criteria: CriterionVerdict[] | null; rules: string[] | null; non_verdict: string | null; exit_code: number | null;
  tail: string | null; on_demand: boolean | null; created_at: string; updated_at: string;
  /** Verify only (remotea PR #24; null from older hosts): sandboxed or not, apart from the exit code; whether the
   * fingerprint covered the whole workspace; the entry's advertised timeout and the deadline it set. */
  isolated?: boolean | null; isolation?: "bwrap" | "none" | null; isolation_reason?: string | null;
  workspace_complete?: boolean | null; workspace_reasons?: string[] | null; timeout_s?: number | null;
  stale_workspace?: boolean | null; deadline_at?: string | null;
  /** CI only (run_ci.py, verify_id `github_ci`): GitHub CI on one pull request head, updated on every poll. `status` is
   * passed, failed or pending; `state` is the finer RunCi state (absent, no_pr, unpushed, cancelled …). */
  source?: "github_ci"; state?: RunCi["state"]; head_sha?: string | null; pr_url?: string | null; run_url?: string | null;
  checks?: CiCheck[]; failed?: { name: string; link: string | null }[]; checked_at?: string | null;
  /** Why a verification did not pass (run_coordinator.classify_verify) and the one-line fix; null when it passed. */
  category?: VerifyCategory | null; action?: string | null;
  /** How long the verify command ran (null from older Eridani). */
  duration_ms?: number | null;
};
/** What the run changed (GET /runs/{id} `changes`): the session's reported PRs and the host's worktree row. */
export type RunChanges = {
  branch: string; worktree: string; pr_urls: string[]; pr_as_of: string | null; ahead?: number | null; behind?: number | null;
  unpushed?: number | null; uncommitted?: number | null; untracked?: number | null; merged?: boolean | null; reported_at: string | null;
};
/** What the agent proposes to change about what you set (agent_plan.plan_proposals); you accept or keep each. */
export type Proposals = {
  criteria?: { id: string; change: "reword" | "remove"; text: string; proposed?: string; because: string }[];
  /** `current` is null when Eridani itself picked a verify command because a criterion asks for test evidence. */
  verify?: { current: { target_id: string; verify_id: string } | null; proposed: { target_id: string; verify_id: string };
    options?: string[]; because?: string };
  completion_policy?: { current: string; proposed: string };
};
export type DetailPage = { turns: boolean; commands: boolean; offset: number; limit: number; remaining?: { turns: number; commands: number } };
export type RunDetail = Run & {
  worker_resume_command?: string | null;
  manual_verification_needs_pr?: boolean;
  manual_pr_delivery_pending?: boolean;
  plan: { revision: number; title: string; prd_text: string; steps: { id: string; title: string; status: string; task_id?: string; note?: string; phase?: string; updated_at?: string; revision?: number; by?: string }[];
    criteria: Criterion[]; verify?: { target_id: string; verify_id: string } | null; required_children?: string[];
    proposals?: Proposals | null; approval_status?: string } | null;
  plan_history?: (NonNullable<RunDetail["plan"]> & { approval_status?: string; frozen_at?: string | null })[];
  history: HistoryEntry[];
  /** `role` "user" is the message typed in the terminal (host `prompt` frame); absent or "assistant" is the agent's
   *  final response, whose `prompt` carries the typed message when the host only sent it with the Stop (older hosts).
   *  `clipped`: the text is cut at 4,000 characters for display and the turn route returns it whole; `truncated`: the
   *  host cut the final response (or the daily quota dropped it), so the rest was never stored. */
  turns: { id: string; seq: number; text: string; clipped: boolean; truncated: boolean; generation: number; at: string; prompt: string;
    role?: "assistant" | "user"; provider_turn_id?: string; provider_session_id?: string }[];
  commands: RunCommand[]; questions: RunQuestion[]; attempts?: Attempt[]; interviews?: Interview[];
  /** Verify ids the run's execution target offers (Set verify). */
  verify_options?: string[];
  /** Each verify id's readiness on the host (caps_version 2); empty or absent for an older host. */
  verify_readiness?: Record<string, { ready: boolean; reason?: string }>;
  /** Turns and commands come newest first, one page at a time; this says whether older ones remain (`remaining`
   *  counts them; older servers leave it out). After `mergeDetail` it describes the oldest page loaded. */
  more?: DetailPage;
  /** A settled run's turns and commands are deleted 90 days after it ended; `expires_at` is null while it runs. */
  retention?: { expires_at: string | null; expired: boolean };
  changes?: RunChanges;
};
/** One turn's whole text (`GET /remotea/runs/{id}/turns/{turn_id}`), for a `clipped` turn's "Full response". */
export type FullTurn = { id: string; seq: number; text: string; truncated: boolean };

/** One labelled fact with its tone: `ok` reassures, `warn` weakens a decision, `plain` is context. */
export type Fact = { key: string; label: string; tone: "ok" | "warn" | "plain"; title?: string };
/** `id` is stable across polls and older pages (the drawer keys bubbles and anchors its scroll by it); `turn` is set on
 *  an agent response so its bubble can show Clipped / Truncated by host and fetch the whole text. */
export type TimelineEntry = { id: string; at: string; kind: "turn" | "command" | "question" | "state" | "attempt" | "plan"; title: string; detail: string;
  /** A hyperplan review round: its findings, the planner's resolutions and the reviewer's questions unfold under it. */
  review?: PlanReviewRow;
  /** `setup`: a host setup problem (a verification that could not run), distinct from `warn` (failing tests, refusals). */
  tone: "plain" | "good" | "warn" | "setup" | "attention"; who: "agent" | "you" | "eridani";
  turn?: { id: string; clipped: boolean; truncated: boolean };
  /** Separate facts shown as labels on the card (a verification's exit code, sandbox and workspace coverage). */
  facts?: Fact[] };

export type PlanDecision = { accept: boolean; text: string };
export type PacketCriterion = { id: string; text: string; status: "met" | "not met" | "unknown"; evidence: string };
export type PacketTests = { verifyId: string; status: string; exitCode: number | null; age: string; isolated: boolean | null;
  /** Stale or incomplete evidence, in words: "stale: the code changed during the run", "workspace incomplete: …". */
  markers: string[]; line: string };
export type ReviewPacket = {
  criteria: PacketCriterion[]; met: number; total: number;
  /** The latest verdict was reached against an earlier plan revision (criteria edited since): Judge again. */
  judgedEarlierPlan: boolean;
  tests: PacketTests | null; testsLine: string;
  prs: { url: string; label: string }[]; prState: "open" | "merged" | null; changesLine: string; branch: string; worktree: string;
  questions: string[]; reason: string;
  /** Approval is a human decision; "verified" is completion the judge established on its own (auto_complete). */
  decision: { kind: "approval" | "approved" | "verified"; text: string } | null;
  /** Only an awaiting_approval run is decided here; needs_you and settled runs show the packet read-only. */
  readOnly: boolean;
  text: string;
};

/** A saved target. `harnesses`/`verify` (and the TargetFacts) are what its host advertised for it, present only when known. */
export type SavedTarget = { id: string; host_id: string; host_target: string; name: string; repo: string; worktree_root: string; record_id: string | null;
  harnesses?: string[]; verify?: string[] } & TargetFacts;
/** A target a host listed in hello. `harnesses` is what the target can start; null when the host did not say (older
 * remotea: its host-wide flags decide). `verify` is its verify ids (absent from older Eridani). */
export type AdvertisedTarget = { host_id: string; host_name: string; host_target: string; repo: string; worktree_root: string;
  harnesses?: string[] | null; verify?: string[];
  /** Whether the advertising host holds its lease now, and when it last said hello (absent from older Eridani). */
  host_connected?: boolean; hello_at?: string | null } & TargetFacts;
export type NeedsTarget = { task_id: string; candidates: SavedTarget[]; advertised: AdvertisedTarget[];
  records: { id: string; title: string; type_id?: string }[] };
export type UnmergedWork = { host_id: string; host_name: string; target: string | null; path: string | null; branch: string | null;
  base: string | null; ahead: number | null; behind: number | null; unpushed: number | null; uncommitted: number | null;
  untracked: number | null; merged: boolean | null; active: boolean | null; reasons: string[] | null;
  /** Why it is listed (agent_control.unmerged_kind); absent from an older Eridani. */
  kind?: "dirty" | "unpushed" | "unmerged" | "unknown" };
/** New session's "Where" options: each host target once (a target saved for several records is one choice), saved
 * and advertised-but-unsaved alike, live ones first. Picking an unsaved one sends its host and name; Eridani saves it. */
export type SessionTarget = { key: string; label: string; detail: string; live: boolean; host_id: string; host_target: string;
  /** The saved target's id; null for one the host lists that is not saved yet. */
  saved_id: string | null };

/** The live session writing a worktree (remotea S-S4). */
export type WorktreeWriter = { surf: string; run_id: string };
/** One managed worktree from GET /remotea/worktrees: the host's worktrees.report row (candidates included), the run
 * bound to it, and `cleanup`, remotea's own commands for a row that loses nothing (null otherwise). `writer` is
 * absent from an older host's rows (it cannot rule out a live writer). */
export type WorktreeRow = {
  host_id: string; host_name: string; repo: string | null; target: string | null; path: string | null; branch: string | null;
  base: string | null; base_ref?: string | null; head: string | null; active: boolean | null; ahead: number | null;
  behind: number | null; unpushed: number | null; upstream: string | null; merged: boolean | null; merged_reason?: string | null;
  uncommitted: number | null; untracked: number | null; ignored: number | null; candidate: boolean | null; reasons: string[] | null;
  writer?: WorktreeWriter | null;
  run: { id: string; state: string; settled: boolean; task_id: string | null; task_title: string | null } | null;
  cleanup: string[] | null;
};
export type WorktreeHost = { id: string; name: string; connected: boolean; report_at: string | null; rescan: boolean; count: number };
export type WorktreeClass = "active" | "dirty" | "unpushed" | "unmerged" | "merged" | "reclaimable" | "unknown";

/** A proposal from Dani (control_start / control_message) waiting for the owner; a start also carries what still
 * stands in its way (no target chosen, server offline). */
export type PendingControl = { id: string; tool: string; summary: string; run_id: string | null; expires_at: string;
  task_id?: string | null; needs_target?: boolean; need?: NeedsTarget | null; problems?: { code: string; message: string }[] };
export type PanelState = { run: string | null; collapsed: boolean };
export type AttentionKey = "confirm" | "answer" | "review_plan" | "repair" | "inspect" | "approve" | "unmerged" | "working" | "done";
export type AttentionGroup = { key: AttentionKey; verb: string; action: boolean; count: number; runs: Run[]; pending: PendingControl[] };

// Legacy-server model choices. Current hosts supply the supported catalog, effort options and actual defaults.
export const HARNESSES = [
  { id: "claude", label: "Claude Code", models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }, { id: "fable", label: "Fable" }] },
  { id: "codex", label: "Codex", models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }, { id: "gpt-6-astra", label: "GPT-6 Astra" }] },
] as const;
export type HarnessId = typeof HARNESSES[number]["id"];
/** A role's harness and model (hyperplan): the reviewer, or a worker apart from the planner. */
export type RoleChoice = { harness: HarnessId; model: string; effort?: string; permission_profile?: string };
/** `harness` / `model` are the planner (the only agent of a classic run). The hyperplan fields are optional so a
 * draft without them is a classic run. */
export type RunDraft = { harness: HarnessId; model: string; effort?: string; permission_profile?: string; interview: "auto" | "skip" | "talk"; target: string | null;
  /** Start in freestyle: no interview, no judge; the only way to start where agents have no Eridani tools. */
  freestyle?: boolean;
  /** Who executes the approved plan; null: the planner's own session ("Same as planner"). */
  worker?: RoleChoice | null;
  /** Hyperplan: `reviewer` reads each plan revision in a fresh read-only session, `rounds` times at most. */
  hyperplan?: boolean; reviewer?: RoleChoice; rounds?: number;
  /** Pause in needs_you(plan_approval) before the work starts (a role run only). */
  approveFinal?: boolean };

/** What stands in a start's way. `blocking` false is a warning (VERIFY_NOT_READY: the run starts and records the
 * failure); `freestyle_ok` lifts a block for a freestyle start (MCP_UNCONFIGURED). Older servers send neither:
 * every problem then blocks, as start_run refuses it. `role` names the hyperplan role a problem is about
 * (HOST_NO_ROLES, HARNESS_UNAVAILABLE for the reviewer or the worker). */
export type PreflightProblem = { code: string; message: string; blocking?: boolean; freestyle_ok?: boolean; role?: "reviewer" | "worker" | string };
/** GET /remotea/runs/preflight: what a start would do, checked without acting. `harnesses` is what the task's
 * target can start (the union over the offered targets while none is chosen, with `harness_note`);
 * `harness_reasons` says why one cannot. */
export type Preflight = {
  target: { id: string; name: string; repo: string; host_id?: string } | null; needs_target: boolean; need: NeedsTarget | null;
  /** The picker's data while a target already resolves, so the dialog can offer another repository for this task
   * (absent from an older Eridani; null while no target resolves or a run is on the task). */
  choices?: NeedsTarget | null;
  problems: PreflightProblem[]; active_run: { id: string; state: RunState } | null;
  interview: boolean; harnesses: Record<string, boolean>;
  harness_reasons?: Record<string, string>; harness_note?: string | null;
  /** The resolved target's readiness (caps_version 2 / remotea PR #20; null when the host did not say):
   * `verify_ready` for the verify ids a run would use, `verify_reasons` why not, `mcp` the agents' Eridani tools. */
  verify_status?: VerifyStatus[] | null; verify_ready?: boolean | null; verify_reasons?: Record<string, string>;
  mcp?: TargetMcp | null;
  /** The resolved target's template check (remotea S-Q3; null when the host did not say). Not ready: a blocking
   * TARGET_NOT_READY problem names the failed checks. */
  template?: TargetTemplate | null;
  /** Whether the resolved target's host can spawn hyperplan roles (`spawn.roles`); null while no target resolves,
   * absent from older Eridani. */
  roles?: boolean | null;
};

/** A latest-only request guard: `begin()` aborts the previous request, and only the newest one may install its
 * result (`current()`). `cancel()` retires whatever is in flight (unmount, or the panel switched runs). */
export type LatestOnly = { begin(): { signal: AbortSignal; current(): boolean }; cancel(): void };
export type RunAction = "message" | "steer" | "replan" | "verify" | "verify-config" | "freestyle" | "approve" | "stop"
  | "criteria" | "judge";
/** POST /remotea/runs/{id}/focus: whether a desktop app was told to bring the run's terminal tab forward. */
export type FocusResult = { sent: true; desktops?: number | null } | { sent: false; reason: string; detail?: string };
