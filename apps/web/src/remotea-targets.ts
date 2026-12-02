import { ago } from "./remotea-timeline";
import type {
  AdvertisedTarget,
  MigrationDraft,
  MigrationTarget,
  NeedsTarget,
  Run,
  SavedTarget,
  SessionTarget,
  TargetTemplate,
  UnmergedWork,
  WorktreeClass,
  WorktreeRow,
} from "./remotea-types";

/** The page's one Unmerged work list: worktrees with work at risk, minus those whose run's pull request GitHub
 * reports merged or closed, each with the run on that branch (to open it) when there is one. */
export function unmergedWithRuns(items: UnmergedWork[], runs: Run[]) {
  const runFor = (w: UnmergedWork) => runs.find(r => !!r.branch && r.branch === w.branch && r.host?.id === w.host_id);
  return items.map(w => ({ ...w, run: runFor(w) ?? null }))
    .filter(w => w.run?.merge?.status !== "merged" && w.run?.merge?.status !== "closed");
}

/** The draft a Settings row starts from: Eridani's own values (blank when the host's config applies). */
export function migrationDraft(m: MigrationTarget): MigrationDraft {
  return { dir: m.source === "eridani" ? m.dir ?? "" : "", pattern: m.source === "eridani" ? m.pattern ?? "" : "",
    override: m.override == null ? "" : String(m.override) };
}

/** The POST body for a row, or the reason it cannot be saved (the server checks the same and more). */
export function migrationBody(m: MigrationTarget, d: MigrationDraft):
  { host_id: string; host_target: string; dir: string | null; pattern: string | null; override: number | null } | string {
  const dir = d.dir.trim(), pattern = d.pattern.trim(), override = d.override.trim();
  if (dir && (dir.startsWith("/") || dir.startsWith("~") || dir.split("/").includes(".."))) return "The folder is relative to the repository, such as migrations/versions.";
  if (pattern && !dir) return "Set the folder together with its file pattern.";
  if (pattern) {
    try { if (!/\((?!\?)/.test(pattern)) return "The file pattern needs a group around the number, such as ^(\\d{4})_."; new RegExp(pattern); }
    catch { return "The file pattern is not a valid regular expression."; }
  }
  if (override && !/^\d{1,5}$/.test(override)) return "The chain head override is a migration number, such as 33.";
  return { host_id: m.host_id, host_target: m.host_target, dir: dir || null, pattern: pattern || null, override: override ? Number(override) : null };
}

/** "migrations/versions (from the host) · head 0032 · next 0033"; for a target with no folder, how to turn it on. */
export function migrationSummary(m: MigrationTarget, now = Date.now()): string {
  const pad = (n: number | null) => n == null ? "none" : String(n).padStart(4, "0");
  if (!m.configured) return "Off: set the folder to have Eridani reserve migration numbers for this repository.";
  const parts = [`${m.dir}${m.source === "host" ? " (from the host)" : ""}`,
    m.head != null ? `head ${pad(m.head)} on the host${m.reported_at ? " (" + ago(m.reported_at, now) + ")" : ""}`
      : m.host_dir && m.host_dir !== m.dir ? `the host reports ${m.host_dir}, not this folder` : "no head reported"];
  if (m.override != null) parts.push(`override ${pad(m.override)}`);
  if (m.last_reserved != null) parts.push(`last reserved ${pad(m.last_reserved)}`);
  parts.push(`next ${pad(m.next)}`);
  return parts.join(" · ");
}

/** Why a target's template keeps agents from starting there ("not ready: repo: …; base: …"), or "" when it is ready
 * or the host did not say. */
export function templateNote(t: { template?: TargetTemplate | null }): string {
  if (!t.template || t.template.ready) return "";
  const fails = (t.template.problems ?? []).filter(p => p.level === "fail").map(p => `${p.check}: ${p.reason}`);
  return "not ready: " + (fails.join("; ") || "the host did not say why");
}

/** The top list's groups, worst first. Merged worktrees kept only by ignored files are not here (Worktrees). */
export const UNMERGED_GROUPS: { kind: NonNullable<UnmergedWork["kind"]>; label: string }[] = [
  { kind: "dirty", label: "Uncommitted changes" },
  { kind: "unpushed", label: "Not pushed" },
  { kind: "unmerged", label: "Pushed, not merged" },
  { kind: "unknown", label: "Can't tell (update remotea)" },
];

export function unmergedGroups<T extends UnmergedWork>(items: T[]) {
  return UNMERGED_GROUPS.map(g => ({ ...g, items: items.filter(w => (w.kind ?? "unknown") === g.kind) })).filter(g => g.items.length);
}

/** Picker options when a start needs a target: saved targets first, then advertised ones not yet saved. A target
 * saved for several records (one row per "Remember for") is offered once, preferring a row on a connected host that
 * still lists it; saving re-binds by host and target anyway. Hosts are never retired, so when more than one host
 * offers a target name each row names its host, and a row on a host that is not connected (or no longer lists the
 * target) says so and sorts after the live ones. */
export function targetOptions(need: NeedsTarget) {
  const detail = (base: string, t: { template?: TargetTemplate | null }) => [base, templateNote(t)].filter(Boolean).join(" · ");
  const adverts = new Map(need.advertised.map(t => [`${t.host_id}:${t.host_target}`, t]));
  const hosts = new Map(need.advertised.map(t => [t.host_id, t]));
  const names = new Map<string, Set<string>>();
  for (const t of [...need.candidates, ...need.advertised]) names.set(t.host_target, (names.get(t.host_target) ?? new Set()).add(t.host_id));
  const live = (t: { host_id: string; host_target: string }) => adverts.get(`${t.host_id}:${t.host_target}`)?.host_connected !== false
    && adverts.has(`${t.host_id}:${t.host_target}`);
  const state = (t: { host_id: string; host_target: string }) => {
    const advert = adverts.get(`${t.host_id}:${t.host_target}`);
    const host = (names.get(t.host_target)?.size ?? 0) > 1 ? hosts.get(t.host_id)?.host_name || `host ${t.host_id.slice(0, 8)}` : "";
    const note = !advert ? "not listed by its host" : advert.host_connected === false ? "host offline" : "";
    return [host, note].filter(Boolean).join(", ");
  };
  const unique = new Map<string, SavedTarget>();
  for (const t of need.candidates) {
    const id = `${t.host_id}:${t.host_target}:${t.repo}`, seen = unique.get(id);
    if (!seen || (!live(seen) && live(t))) unique.set(id, t);
  }
  const saved = [...unique.values()].map(t => ({ key: `saved:${t.id}`, label: t.name || t.host_target,
    detail: [detail(t.repo, t), state(t)].filter(Boolean).join(" · "), saved: t, live: live(t) }));
  const known = new Set(need.candidates.map(t => `${t.host_id}:${t.host_target}`));
  const offered = need.advertised.filter(t => !known.has(`${t.host_id}:${t.host_target}`))
    .map(t => ({ key: `host:${t.host_id}:${t.host_target}`, label: t.host_target,
      detail: [detail(t.repo || t.host_name, t), state(t)].filter(Boolean).join(" · "), advertised: t, live: live(t) }));
  // Stable: live rows keep their order ahead of stale ones, so the picker's default (the first row) is a live target.
  return [...saved.filter(o => o.live), ...offered.filter(o => o.live), ...saved.filter(o => !o.live), ...offered.filter(o => !o.live)];
}

export function sessionTargets(candidates: SavedTarget[], advertised: AdvertisedTarget[]): SessionTarget[] {
  const seen = new Set<string>(), out: SessionTarget[] = [];
  for (const o of targetOptions({ task_id: "", candidates, advertised, records: [] })) {
    const t: { host_id: string; host_target: string } = "saved" in o ? o.saved : o.advertised;
    const key = `${t.host_id}:${t.host_target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key: o.key, label: o.label, detail: o.detail, live: o.live, host_id: t.host_id, host_target: t.host_target,
      saved_id: "saved" in o ? o.saved.id : null });
  }
  return out;
}

/** The picker's default "Remember for": the nearest record that is not a task (usually the project), so the choice
 * also covers the task's siblings; else the task's own record; else "task" (only this task). */
export function defaultScope(need: NeedsTarget) {
  return (need.records.find(r => r.type_id && r.type_id !== "task") ?? need.records[0])?.id ?? "task";
}

/** A NEEDS_TARGET error's data, when it carries what the picker needs (a target without a server does not). */
export function needsTargetData(data: unknown): NeedsTarget | null {
  const need = data as Partial<NeedsTarget> | null;
  return need && typeof need.task_id === "string" && Array.isArray(need.candidates) && Array.isArray(need.advertised)
    && Array.isArray(need.records) ? need as NeedsTarget : null;
}

/** A short "why it is listed" line for an unmerged worktree. */
export function unmergedSummary(w: UnmergedWork) {
  const parts = [w.ahead ? `${w.ahead} ahead of ${w.base || "base"}` : "", w.unpushed ? `${w.unpushed} unpushed` : "",
    w.uncommitted ? `${w.uncommitted} uncommitted` : "", w.untracked ? `${w.untracked} untracked` : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : (w.reasons ?? []).join(", ") || "unmerged";
}

// ---------------------------------------------------------------- worktree maintenance (S-Q4)

export const WORKTREE_CLASSES: { id: WorktreeClass; label: string; hint: string }[] = [
  { id: "active", label: "Active", hint: "A live session writes here, or its run has not settled." },
  { id: "dirty", label: "Dirty", hint: "Uncommitted changes or untracked files." },
  { id: "unpushed", label: "Unpushed", hint: "Commits that are not on origin." },
  { id: "unmerged", label: "Unmerged", hint: "Pushed but not merged into its base yet (an open pull request)." },
  { id: "merged", label: "Merged", hint: "Merged into its base, but something else keeps it (ignored files, a lock, detached HEAD)." },
  { id: "reclaimable", label: "Reclaimable", hint: "Merged or empty, clean, no writer: removing it loses nothing." },
  { id: "unknown", label: "Unknown", hint: "The host did not report enough to judge (older remotea), or a check failed." },
];

const gone = (row: Pick<WorktreeRow, "reasons">) => (row.reasons ?? []).some(r => r.startsWith("folder missing"));

/** Which bucket a worktree falls in, worst first: active (a live writer or an unsettled run), dirty, unpushed,
 * unmerged, reclaimable (the host says nothing is lost and names no writer, or the folder is already gone), merged
 * (merged, but kept by something else), unknown (an older host's row without the fields, or anything else). Only
 * `reclaimable` is ever offered for removal. */
export function worktreeClass(row: WorktreeRow): WorktreeClass {
  if (typeof row.uncommitted !== "number" || typeof row.candidate !== "boolean" || !Array.isArray(row.reasons)) return "unknown";
  if (row.active || row.writer || (row.run && !row.run.settled)) return "active";
  const knowsWriter = "writer" in row && row.writer === null;
  if (gone(row)) return knowsWriter ? "reclaimable" : "unknown";
  if (row.uncommitted > 0 || (row.untracked ?? 0) > 0) return "dirty";
  if ((row.unpushed ?? 0) > 0 || (row.merged === false && !row.upstream)) return "unpushed";
  if (row.merged === false) return "unmerged";
  if (row.candidate) return knowsWriter ? "reclaimable" : "unknown";
  if (row.merged === true) return "merged";
  return "unknown";
}

/** What removing a worktree would lose (or why it must not be removed now), one plain line each. */
export function worktreeLoss(row: WorktreeRow): string[] {
  const out: string[] = [];
  if (row.writer) out.push(`a live session writes here (${row.writer.surf})`);
  else if (row.active) out.push("a live session works here");
  if (row.run && !row.run.settled) out.push(`its run is still ${row.run.state.replace(/_/g, " ")}`);
  if (row.uncommitted) out.push(`${row.uncommitted} uncommitted change${row.uncommitted === 1 ? "" : "s"}`);
  if (row.untracked) out.push(`${row.untracked} untracked file${row.untracked === 1 ? "" : "s"}`);
  if (row.ignored) out.push(`${row.ignored} ignored file${row.ignored === 1 ? "" : "s"} (e.g. .env), deleted by a removal`);
  if (row.unpushed) out.push(`${row.unpushed} commit${row.unpushed === 1 ? "" : "s"} not on origin`);
  else if (row.merged === false && !row.upstream) out.push(`${row.ahead ? row.ahead + " commit(s)" : "commits"} that exist only here`);
  else if (row.merged === false) out.push(`not merged into ${row.base_ref || row.base || "its base"}`);
  if (!out.length && worktreeClass(row) === "unknown") out.push((row.reasons ?? []).join("; ") || "the host did not report enough to tell (update remotea)");
  if (!out.length && worktreeClass(row) !== "reclaimable") out.push((row.reasons ?? []).join("; ") || "kept by the host");
  return out;
}

export function worktreeCounts(rows: WorktreeRow[]) {
  const counts = Object.fromEntries(WORKTREE_CLASSES.map(c => [c.id, 0])) as Record<WorktreeClass, number>;
  for (const row of rows) counts[worktreeClass(row)] += 1;
  return counts;
}

export const worktreeKey = (row: Pick<WorktreeRow, "host_id" | "path" | "branch">) => `${row.host_id}:${row.path ?? row.branch ?? ""}`;

/** The review step: the reclaimable rows (each with its commands) and every other row refused with what it would
 * lose. `commands` holds only the selected reclaimable rows' commands, grouped per host, for the owner to run there:
 * Eridani has no removal command (remotea advertises none), and a row without commands is never included. */
export function removalPlan(rows: WorktreeRow[], selected: ReadonlySet<string>) {
  const reclaimable = rows.filter(r => worktreeClass(r) === "reclaimable" && r.cleanup?.length);
  const refused = rows.filter(r => !reclaimable.includes(r)).map(row => ({ row, lost: worktreeLoss(row) }));
  const chosen = reclaimable.filter(r => selected.has(worktreeKey(r)));
  const hosts = [...new Set(chosen.map(r => r.host_id))];
  const commands = hosts.flatMap(h => {
    const mine = chosen.filter(r => r.host_id === h);
    return [`# On ${mine[0].host_name} (in WSL): ${mine.length} worktree${mine.length === 1 ? "" : "s"}`,
      ...mine.flatMap(r => [`# ${r.target ?? ""} ${r.branch ?? r.path ?? ""}`.trimEnd(), ...(r.cleanup ?? [])])];
  });
  return { reclaimable, refused, chosen, commands };
}
