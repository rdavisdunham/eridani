import {
  matchesOrganization,
  type Organization,
  type OrganizationFilter,
} from "./productivity";
import { useEffect, useMemo, useState } from "react";
import { CalendarDays, Clock3, Plus, Repeat2, Check } from "lucide-react";
import { matchesTaskFilters, type TaskFilters } from "./work-views";
import { CalendarView } from "./CalendarView";
import type { GoogleStatus } from "./GoogleSettings";
import { rangeView, rememberRange, type CalendarRangeData } from "./calendar-cache";
import { api } from "./api";
import { timeLabel } from "./components";
import {
  calendarRange,
  type CalendarMode,
  matchesStatus,
  scheduleProject,
} from "./workspace";
import type { Task, Schedule, Notice, Project, CalendarEntry } from "./types";

type Props = {
  taskFilters: TaskFilters;
  organization: Organization;
  organizationFilter: OrganizationFilter;
  onGoogleEvent: (event: CalendarEntry) => void;
  highlight?: string | null;
  calendar: boolean;
  calendarMode: CalendarMode;
  onCalendarMode: (mode: CalendarMode) => void;
  day: string;
  onDay: (day: string) => void;
  today: string;
  tasks: Task[];
  schedules: Schedule[];
  notices: Notice[];
  projects: Project[];
  zone: string;
  query: string;
  status: string;
  project: string;
  kind: string;
  busy: boolean;
  onSchedule: (schedule: Schedule) => void;
  createTask: (date?: string) => void;
  createReminder: (date?: string) => void;
  mutate: (tool: string, args: unknown, message: string) => Promise<unknown>;
  onVisible: (ids: string[]) => void;
};
export function Workspace(p: Props) {
  // Every range fetched this session, so switching month -> week -> day draws from rows
  // already loaded instead of blanking the grid while the narrower range is fetched.
  const [calendarCache, setCalendarCache] = useState<CalendarRangeData[]>([]);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { days, from, end } = useMemo(
    () => calendarRange(p.day, p.calendarMode),
    [p.day, p.calendarMode],
  );
  const currentData = useMemo(
    () => rangeView(calendarCache, from, end, p.zone),
    [calendarCache, from, end, p.zone],
  );
  useEffect(() => {
    if (!p.calendar) return;
    let current = true;
    // Rows already loaded for this range (or a wider one) stay drawn while it refreshes;
    // only a range nothing covers shows the loading state.
    setError("");
    api<{ items: CalendarEntry[]; truncated: boolean; google?: GoogleStatus }>(
      "/calendar?start=" +
        from +
        "&end=" +
        end +
        "&timezone=" +
        encodeURIComponent(p.zone),
    )
      .then((data) => {
        if (current)
          setCalendarCache((cache) =>
            rememberRange(cache, { ...data, from, end, zone: p.zone }),
          );
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [
    p.calendar,
    from,
    end,
    p.zone,
    p.tasks,
    p.schedules,
    p.notices,
    retry,
  ]);
  const query = p.query.trim().toLocaleLowerCase();
  const selectedProject = p.projects.find(
    (project) => project.name === p.project,
  )?.id;
  const hasTaskFilters = Object.values(p.taskFilters).some(Boolean);
  const reminders = p.schedules
    .filter(
      (s) =>
        !hasTaskFilters ||
        !!p.tasks.find(
          (t) => t.id === s.task_id && matchesTaskFilters(t, p.taskFilters),
        ),
    )
    .filter((s) =>
      matchesOrganization(
        p.tasks.find((t) => t.id === s.task_id) ?? { project_id: s.project_id },
        p.organizationFilter,
        p.organization,
      ),
    )
    .filter(
      (s) =>
        (!s.task_id || p.kind === "reminder") &&
        matchesStatus(s.status, p.status) &&
        (!p.project || scheduleProject(s, p.tasks, p.projects) === p.project) &&
        (!query ||
          [s.title, scheduleProject(s, p.tasks, p.projects)]
            .join(" ")
            .toLocaleLowerCase()
            .includes(query)),
    )
    .sort((a, b) =>
      (a.next_run_at ?? a.anchor_at).localeCompare(
        b.next_run_at ?? b.anchor_at,
      ),
    );
  const events = (currentData?.items ?? []).filter(
    (e) =>
      (!hasTaskFilters ||
        !!p.tasks.find(
          (t) =>
            (t.id === e.task_id ||
              (e.kind === "task" && t.id === e.entity_id)) &&
            matchesTaskFilters(t, p.taskFilters),
        )) &&
      matchesOrganization(
        p.tasks.find((t) => t.id === e.task_id) ?? e,
        p.organizationFilter,
        p.organization,
      ) &&
      matchesStatus(e.status, p.status) &&
      (p.kind === "all" ||
        (p.kind === "task"
          ? e.kind === "task"
          : e.kind === "reminder" || e.kind === "routine")) &&
      (!p.project || e.project_id === selectedProject) &&
      (!query || e.title.toLocaleLowerCase().includes(query)),
  );
  const visible = p.calendar
    ? events
        .filter((e) => p.calendarMode === "week" || e.date === p.day)
        .map((e) => e.entity_id)
    : reminders.map((s) => s.id);
  const visibleKey = visible.slice(0, 60).join(",");
  useEffect(
    () => p.onVisible(visibleKey ? visibleKey.split(",") : []),
    [visibleKey, p.onVisible],
  );
  const openEntry = (e: CalendarEntry) => p.onGoogleEvent(e);
  const reminderRow = (s: Schedule, linked = false) => {
    const outstanding = p.notices.find(
      (n) => n.schedule_id === s.id && !n.completed_at,
    );
    const completed = s.status === "completed";
    return (
      <article
        className={
          "work-reminder " +
          (linked ? "linked-reminder " : "") +
          (completed ? "done" : "") +
          (p.highlight === s.id ? " record-highlight" : "")
        }
        key={s.id}
        id={"record-" + s.id}
        tabIndex={-1}
      >
        <span className="item-icon">
          {s.recurrence ? <Repeat2 size={17} /> : <Clock3 size={17} />}
        </span>
        <button className="task-info" onClick={() => p.onSchedule(s)}>
          <span className="task-title">{s.title}</span>
          <span className="task-meta">
            <span>
              {s.status === "finished"
                ? "Delivered, waiting for you"
                : s.status === "completed"
                  ? "Completed"
                  : s.status === "cancelled"
                    ? "Cancelled"
                    : timeLabel(s.next_run_at ?? s.anchor_at, p.zone)}
            </span>
            {s.recurrence && <span>Repeats</span>}
            {!linked && scheduleProject(s, p.tasks, p.projects) && (
              <span>{scheduleProject(s, p.tasks, p.projects)}</span>
            )}
          </span>
        </button>
        {["active", "finished"].includes(s.status) &&
          (!s.recurrence || outstanding) && (
            <button
              className="icon-button"
              disabled={p.busy}
              aria-label={
                (s.recurrence ? "Complete occurrence of " : "Complete ") +
                s.title
              }
              onClick={() =>
                void p.mutate(
                  s.recurrence ? "notification.complete" : "schedule.complete",
                  s.recurrence
                    ? { notification_id: outstanding!.id }
                    : { schedule_id: s.id, expected_revision: s.revision },
                  s.recurrence
                    ? "Occurrence completed. The routine continues."
                    : "Reminder completed",
                )
              }
            >
              <Check size={17} />
            </button>
          )}
      </article>
    );
  };
  return (
    <section
      className="work-space-panel"
      aria-label={p.calendar ? "Calendar workspace" : "Tasks workspace"}
      id={p.calendar ? undefined : "task-workspace"}
      role={p.calendar ? undefined : "tabpanel"}
      aria-labelledby={p.calendar ? undefined : "task-tab-all"}
    >
      {!p.calendar && <div className="workspace-actions">
        <span className="footnote">Task alerts</span>
        <details className="workspace-add action-menu"><summary>Actions</summary><div>
          <button
            className="secondary compact"
            onClick={() => p.createReminder()}
          >
            <Clock3 size={15} />
            Task reminder
          </button>
          <button
            className="primary compact"
            onClick={() => p.createTask()}
          >
            <Plus size={16} />
            New task
          </button>
        </div></details>
      </div>}
      {p.calendar ? (
        <CalendarView
          day={p.day}
          today={p.today}
          zone={p.zone}
          mode={p.calendarMode}
          days={days}
          events={events}
          loaded={!!currentData}
          truncated={!!currentData?.truncated}
          warnings={currentData?.warnings}
          google={currentData?.google}
          error={error}
          highlight={p.highlight}
          filtered={
            !!(
              query ||
              p.project ||
              hasTaskFilters ||
              Object.values(p.organizationFilter).some(Boolean) ||
              p.status !== "all" ||
              p.kind !== "all"
            )
          }
          onDay={p.onDay}
          onMode={p.onCalendarMode}
          onEntry={openEntry}
          onRetry={() => setRetry((n) => n + 1)}
          mutate={p.mutate}
        />
      ) : (
        <>
          {reminders.map((s) => reminderRow(s))}

          {!visible.length && (
            <div className="empty-state">
              <CalendarDays size={28} />
              <h3>{p.tasks.length ? "No tasks match this view." : "Your tasks start here."}</h3>
              <p>{p.tasks.length ? "Try removing a filter or choose All. Your other tasks are still saved." : "Add your first task above. Dates and projects can come later."}</p>
            </div>
          )}
        </>
      )}
    </section>
  );
}
