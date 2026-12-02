import {
  HARNESSES,
  type HarnessId,
  type Host,
  type Preflight,
  type PreflightProblem,
  type RoleChoice,
  type RunDraft,
} from "./remotea-types";

export const DEFAULT_DRAFT: RunDraft = { harness: "claude", model: "", interview: "auto", target: null,
  worker: null, hyperplan: false, reviewer: { harness: "codex", model: "" }, rounds: 2, approveFinal: true };
export const ROUNDS_MIN = 1, ROUNDS_MAX = 10;
/** Where the Run dialog remembers the last agent, worker and hyperplan choices (never the target or freestyle). */
export const DRAFT_STORAGE_KEY = "eri-run-draft";

function roleChoice(value: unknown): RoleChoice | null {
  const v = value as Partial<RoleChoice> | null;
  if (!v || !HARNESSES.some(h => h.id === v.harness)) return null;
  const harness = v.harness as HarnessId;
  return { harness, model: typeof v.model === "string" ? v.model : "", ...(typeof v.effort === "string" ? { effort: v.effort } : {}), ...(typeof v.permission_profile === "string" ? { permission_profile: v.permission_profile } : {}) };
}
/** The draft the dialog opens with: the remembered choices where they are still offered, else the defaults. */
export function restoreDraft(stored: string | null): RunDraft {
  let saved: Record<string, unknown> = {};
  try { saved = stored ? JSON.parse(stored) ?? {} : {}; } catch { saved = {}; }
  if (typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const planner = roleChoice({ harness: saved.harness, model: saved.model, effort: saved.effort, permission_profile: saved.permission_profile });
  const rounds = typeof saved.rounds === "number" && Number.isInteger(saved.rounds) ? Math.min(ROUNDS_MAX, Math.max(ROUNDS_MIN, saved.rounds)) : DEFAULT_DRAFT.rounds;
  return { ...DEFAULT_DRAFT, ...(planner ?? {}), worker: roleChoice(saved.worker), hyperplan: saved.hyperplan === true,
    reviewer: roleChoice(saved.reviewer) ?? DEFAULT_DRAFT.reviewer, rounds,
    approveFinal: typeof saved.approveFinal === "boolean" ? saved.approveFinal : DEFAULT_DRAFT.approveFinal };
}
export function storedDraft(draft: RunDraft): string {
  const { harness, model, effort, permission_profile, worker, hyperplan, reviewer, rounds, approveFinal } = draft;
  return JSON.stringify({ harness, model, effort, permission_profile, worker: worker ?? null, hyperplan: !!hyperplan, reviewer, rounds, approveFinal });
}
/** The worker apart from the planner, or null when it is the planner itself (same harness and model). */
export function splitWorker(draft: RunDraft): RoleChoice | null {
  const w = draft.worker;
  if (!w) return null;
  const same = w.harness === draft.harness && w.model === draft.model && w.effort === draft.effort && w.permission_profile === draft.permission_profile;
  return same ? null : w;
}
/** Whether the draft starts a run with roles (a reviewer, or a worker apart from the planner). */
export function roleRun(draft: RunDraft) {
  return !draft.freestyle && (!!draft.hyperplan || !!splitWorker(draft));
}
/** The draft as it can start: a classic run when the host cannot spawn roles (`roles` false) or in freestyle. */
export function effectiveDraft(draft: RunDraft, roles: boolean | null | undefined): RunDraft {
  return roles === false || draft.freestyle ? { ...draft, hyperplan: false, worker: null } : draft;
}

/** Can any connected host start this harness? (`caps.harnesses.<id>.spawn` from hello.) */
export function harnessAvailable(hosts: Host[], id: HarnessId) {
  return hosts.some(h => h.connected && !!(h.harnesses?.[id] as { spawn?: boolean } | undefined)?.spawn);
}

const rolePart = (c: RoleChoice) => ({ harness: c.harness, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(c.permission_profile ? { permission_profile: c.permission_profile } : {}) });

/** The body for POST /remotea/runs. "Auto" leaves `interview` to the backend (interview unless the task is planned).
 * `reviewer` (with `rounds`), `worker` and `approve_final` are sent only when they make it a role run; a classic
 * run's body is what it always was. */
export function startBody(taskId: string, draft: RunDraft) {
  const model = draft.model || undefined;
  const worker = splitWorker(draft), reviewer = draft.hyperplan ? draft.reviewer ?? DEFAULT_DRAFT.reviewer! : null;
  const roles = roleRun(draft) ? {
    ...(reviewer ? { reviewer: rolePart(reviewer), rounds: draft.rounds ?? DEFAULT_DRAFT.rounds } : {}),
    ...(worker ? { worker: rolePart(worker) } : {}), approve_final: draft.approveFinal ?? true,
  } : {};
  return { task_id: taskId, harness: draft.harness, ...(model ? { model } : {}), ...(draft.effort ? { effort: draft.effort } : {}), ...(draft.permission_profile ? { permission_profile: draft.permission_profile } : {}),
    ...(draft.target ? { execution_target_id: draft.target } : {}), ...(draft.interview === "skip" && !draft.freestyle ? { interview: false } : {}),
    // "Talk it through": the run opens as a conversation and plans when the owner says so (run_brainstorm.py).
    ...(draft.interview === "talk" && !draft.freestyle ? { brainstorm: true } : {}),
    ...(draft.freestyle ? { freestyle: true } : {}), ...roles };
}

/** Why the Run dialog offers no reviewer or separate worker: the host does not advertise `spawn.roles`. */
export const ROLES_UNAVAILABLE = "This remotea server cannot run a reviewer or a separate worker yet: update remotea (it must advertise spawn.roles).";

/** The problem that keeps the dialog's Start disabled for this draft, if any; whether a freestyle start lifts it
 * (`freestyle`: offer the toggle). */
export function startBlock(p: Preflight | null | undefined, draft: Pick<RunDraft, "freestyle">):
  { problem: PreflightProblem | null; freestyle: boolean } {
  const blocking = (p?.active_run ? [] : p?.problems ?? []).filter(x => x.blocking !== false);
  const problem = blocking.find(x => !(x.freestyle_ok && draft.freestyle)) ?? null;
  return { problem, freestyle: blocking.length > 0 && blocking.every(x => x.freestyle_ok) };
}

/** The preflight URL; `target` is the execution target the picker just saved, so the re-read resolves to it.
 * `roles` asks whether the target can also start the reviewer's and the worker's harnesses. */
export function preflightUrl(taskId: string, harness: string, target?: string | null, roles: { reviewer?: string | null; worker?: string | null } = {}) {
  return `/remotea/runs/preflight?task_id=${encodeURIComponent(taskId)}&harness=${encodeURIComponent(harness)}`
    + (target ? `&execution_target_id=${encodeURIComponent(target)}` : "")
    + (roles.reviewer ? `&reviewer_harness=${encodeURIComponent(roles.reviewer)}` : "")
    + (roles.worker ? `&worker_harness=${encodeURIComponent(roles.worker)}` : "");
}

/** After the dialog's picker saves a target: remember it in the draft and close the picker, so the preflight is
 * read again for that target (its harnesses, verify and MCP notes) instead of starting at once. */
export function afterTargetSaved(draft: RunDraft, target: string): { draft: RunDraft; need: null } {
  return { draft: { ...draft, target }, need: null };
}

/** The dialog's notes under the agent choice: the target's verify command not ready, agents without Eridani tools. */
export function preflightNotes(p: Preflight | null | undefined): string[] {
  if (!p || p.active_run) return [];
  const notes: string[] = [];
  if (p.verify_ready === false) {
    const reasons = Object.entries(p.verify_reasons ?? {}).map(([id, why]) => `${id}: ${why}`);
    notes.push("This target's verify command is not ready" + (reasons.length ? ` (${reasons.join("; ")})` : "") + ".");
  }
  if (p.mcp && !p.mcp.configured) notes.push(`Agents on this target have no Eridani tools: ${p.mcp.reason || "the host did not say why"}.`);
  return notes;
}

/** Preflight problem codes that the guided setup view (Settings → Connections → remotea, `RemoteaReadiness`) explains
 * with a fix: no server, the server offline, a target the host does not advertise or whose template is not ready,
 * agents without Eridani tools, a harness that cannot start, a verify command that is not ready. */
export const SETUP_PROBLEMS = new Set(["NEEDS_TARGET", "HOST_MISSING", "HOST_OFFLINE", "HOST_DEGRADED", "TARGET_NOT_ADVERTISED",
  "TARGET_NOT_READY", "HARNESS_UNAVAILABLE", "NO_HARNESS", "MCP_UNCONFIGURED", "MCP_NOT_CONFIGURED", "VERIFY_NOT_READY"]);

/** Why the Run dialog links to the guided setup view, or "" when nothing the setup view fixes stands in the way:
 * a target to choose, a setup problem from the preflight, or the picked agent unable to start on the target. */
export function setupReason(p: Preflight | null | undefined, harness: HarnessId): string {
  if (!p || p.active_run) return "";
  if (p.needs_target) return "No repository is set up for this task yet.";
  const found = p.problems.find(x => SETUP_PROBLEMS.has(x.code));
  if (found) return found.message;
  if (p.harnesses?.[harness] === false) return p.harness_reasons?.[harness] || "This agent cannot start on this task's target.";
  return "";
}

/** Whether the Run dialog may pick a harness, and why not. The preflight decides for the task's target; only
 * when there is no preflight (it failed, or is still loading) does any connected host count (`harnessAvailable`). */
export function harnessChoice(pre: Preflight | null | undefined, hosts: Host[], id: HarnessId): { ok: boolean; reason?: string } {
  const label = HARNESSES.find(h => h.id === id)?.label ?? id;
  const said = pre?.harnesses?.[id];
  if (said === undefined) {
    return harnessAvailable(hosts, id) ? { ok: true } : { ok: false, reason: `Your remotea server cannot start ${label} yet.` };
  }
  if (said) return { ok: true };
  return { ok: false, reason: pre?.harness_reasons?.[id] || `This task's target cannot start ${label}.` };
}

export function preflightLine(p: Preflight | null): string {
  if (!p) return "Where it runs is chosen when the run starts.";
  if (p.active_run) return "An agent run is already working on this task.";
  if (p.needs_target) return "Choose where this task's agent should run.";
  if (p.target) return `Runs in ${p.target.name}${p.target.repo ? " · " + p.target.repo : ""}.`;
  return p.problems[0]?.message ?? "No remotea server can take this run yet.";
}

/** The run composer's keys: Enter queues, Ctrl/Cmd+Enter steers, Shift+Enter is a new line. */
export function composerAction(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean }): "queue" | "steer" | null {
  if (e.key !== "Enter" || e.shiftKey || e.altKey) return null;
  return e.ctrlKey || e.metaKey ? "steer" : "queue";
}
