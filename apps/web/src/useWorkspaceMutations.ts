import { useRef } from "react";
import { ApiError, command } from "./api";
import { isFinishedTask } from "./task-finished";
import { matchesTaskFilters, type TaskFilters } from "./work-views";
import type { OrganizationFilter } from "./productivity";
import type { Project, Task, View } from "./types";

export type UseWorkspaceMutationsDeps = {
  setBusy: (on: boolean) => void;
  setError: (message: string) => void;
  setToast: (message: string) => void;
  setMemoryRevision: React.Dispatch<React.SetStateAction<number>>;
  setSyncWarning: (message: string) => void;
  load: () => Promise<unknown>;
  listFinish: {
    result: (tool: string, data: unknown) => boolean;
    refused: (err: ApiError) => boolean;
  };
  setQuick: React.Dispatch<React.SetStateAction<string>>;
  quick: string;
  query: string;
  taskFilters: TaskFilters;
  taskStatus: string;
  view: View;
  projects: Project[];
  projectFilter: string;
  organizationFilter: OrganizationFilter;
  today: string;
  setTasks: React.Dispatch<React.SetStateAction<Task[]>>;
  setDailyFinished: React.Dispatch<React.SetStateAction<Task[]>>;
  openTaskCard: (task: Task) => void;
};

export function useWorkspaceMutations(deps: UseWorkspaceMutationsDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const retryRef = useRef<null | (() => Promise<void>)>(null);
  const pendingCommands = useRef(
    new Map<string, ReturnType<typeof command<unknown>>>(),
  );

  async function mutate<T>(
    tool: string,
    args: unknown,
    success: string,
    options: { background?: boolean } = {},
  ): Promise<T | undefined> {
    // A lost response may hide a committed write. Repeated Save must reuse its receipt.
    const key = JSON.stringify([tool, args]);
    const request =
      pendingCommands.current.get(key) ?? command<unknown>(tool, args);
    pendingCommands.current.set(key, request);
    async function send() {
      const d = depsRef.current;
      if (!options.background) {
        d.setBusy(true);
        d.setError("");
      }
      try {
        const result = await request.send();
        pendingCommands.current.delete(key);
        // The memory list is fetched separately; refresh it after memory writes.
        if (tool.startsWith("memory.")) d.setMemoryRevision((v) => v + 1);
        await d.load().catch(() =>
          d.setSyncWarning(
            "Saved. The workspace will refresh when the connection returns.",
          ),
        );
        if (!d.listFinish.result(tool, result.data)) d.setToast(success);
        retryRef.current = null;
        if (result.data && typeof result.data === "object")
          Object.defineProperty(result.data, "__command_id", { value: result.command_id, enumerable: false });
        return result.data as T;
      } catch (e) {
        const err = e as ApiError;
        if (err.code !== "NETWORK") pendingCommands.current.delete(key);
        // Finishing a quick list that still has unchecked items asks first instead of failing.
        if (d.listFinish.refused(err)) return undefined;
        d.setError(
          tool === "task.batch" && err.code === "REVISION_CONFLICT"
            ? "One of these tasks changed. Close this editor and reopen the selection to review its latest values."
            : err.message,
        );
        // Keep the authored draft intact on revision conflict.
        if (err.code === "NETWORK")
          retryRef.current = async () => {
            await send();
          };
        return undefined;
      } finally {
        if (!options.background) d.setBusy(false);
      }
    }
    return send();
  }

  // Quick captures are queued and sent in order; nothing typed is ever dropped while
  // another save is in flight. A failed capture is put back into the input.
  const captureQueue = useRef<{ title: string; args: Record<string, unknown> }[]>([]);
  const capturing = useRef(false);
  const captureContext = useRef({
    query: deps.query,
    taskFilters: deps.taskFilters,
    taskStatus: deps.taskStatus,
    view: deps.view,
  });
  captureContext.current = {
    query: deps.query,
    taskFilters: deps.taskFilters,
    taskStatus: deps.taskStatus,
    view: deps.view,
  };

  async function drainCaptures() {
    if (capturing.current) return;
    capturing.current = true;
    try {
      while (captureQueue.current.length) {
        const item = captureQueue.current[0];
        const result = await mutate<Task>("task.create", item.args, "Task added", { background: true });
        captureQueue.current.shift();
        const d = depsRef.current;
        if (!result) {
          d.setQuick((current) => (current.trim() ? current : item.title));
          continue;
        }
        // Keep a newly captured record discoverable even when the current filters exclude it.
        const { query, taskFilters, taskStatus, view } = captureContext.current;
        const matches =
          (!query || result.title.toLowerCase().includes(query.toLowerCase())) &&
          matchesTaskFilters(result, taskFilters) &&
          (taskStatus === "active" || taskStatus === "all" || taskStatus === result.status);
        if (!matches || (!result.planned_date && ["today", "week"].includes(view))) {
          d.openTaskCard(result);
        }
      }
    } finally {
      capturing.current = false;
    }
  }

  function add(e: React.FormEvent) {
    e.preventDefault();
    const d = depsRef.current;
    const title = d.quick.trim();
    if (!title) return;
    d.setError("");
    captureQueue.current.push({
      title,
      args: {
        title,
        project_id:
          d.view === "inbox"
            ? null
            : (d.projects.find((p) => p.name === d.projectFilter)?.id ?? null),
        space_id: d.view === "inbox" ? null : d.organizationFilter.space || null,
        area_id: d.view === "inbox" ? null : d.organizationFilter.area || null,
        planned_date: ["today", "week"].includes(d.view) ? d.today : null,
      },
    });
    d.setQuick("");
    void drainCaptures();
  }

  // Completion toggles apply immediately and roll back if the server rejects them.
  const toggling = useRef(new Set<string>());
  async function toggle(task: Task) {
    if (toggling.current.has(task.id)) return;
    toggling.current.add(task.id);
    const completed = isFinishedTask(task);
    const optimistic: Task = {
      ...task,
      status: completed ? "open" : "completed",
      completed_at: completed ? null : new Date().toISOString(),
      finished_at: completed ? null : new Date().toISOString(),
      archived: false,
    };
    const d = depsRef.current;
    d.setTasks((items) =>
      items.some((t) => t.id === task.id)
        ? items.map((t) => (t.id === task.id ? optimistic : t))
        : [...items, optimistic],
    );
    d.setDailyFinished((items) => items.map((t) => (t.id === task.id ? optimistic : t)));
    try {
      const result = await mutate(
        completed ? "task.reopen" : "task.complete",
        { task_id: task.id, expected_revision: task.revision },
        completed ? "Task reopened" : "Task completed",
        { background: true },
      );
      if (result === undefined) {
        d.setDailyFinished((items) =>
          items.map((t) => (t.id === task.id && t.revision === task.revision ? task : t)),
        );
        d.setTasks((items) =>
          items.map((t) => (t.id === task.id && t.revision === task.revision ? task : t)),
        );
      }
    } finally {
      toggling.current.delete(task.id);
    }
  }

  return {
    mutate,
    add,
    toggle,
    retryRef,
  };
}
