import { OrganizationFilters } from "./Productivity";
import { humanLabel } from "./ux";
import { emptyFilter, type Organization, type OrganizationFilter } from "./productivity";
import { emptyTaskFilters, type TaskFilters, type WorkGroup, type WorkSort } from "./work-views";
import type { ViewState as SavedViewState } from "./saved-views";
import type { Project, View } from "./types";

type Props = {
  view: View;
  organization: Organization;
  organizationFilter: OrganizationFilter;
  setOrganizationFilter: (value: OrganizationFilter) => void;
  taskStatus: SavedViewState["status"];
  setTaskStatus: (value: SavedViewState["status"]) => void;
  projectFilter: string;
  setProjectFilter: (value: string) => void;
  projects: Project[];
  taskFilters: TaskFilters;
  setTaskFilters: (value: TaskFilters) => void;
  workSort: WorkSort;
  setWorkSort: (value: WorkSort) => void;
  workGroup: WorkGroup;
  setWorkGroup: (value: WorkGroup) => void;
  workKind: "all" | "task" | "reminder";
  setWorkKind: (value: "all" | "task" | "reminder") => void;
  setQuery: (value: string) => void;
};

export function WorkFilterFields({
  view,
  organization,
  organizationFilter,
  setOrganizationFilter,
  taskStatus,
  setTaskStatus,
  projectFilter,
  setProjectFilter,
  projects,
  taskFilters,
  setTaskFilters,
  workSort,
  setWorkSort,
  workGroup,
  setWorkGroup,
  workKind,
  setWorkKind,
  setQuery,
}: Props) {
  return (
    <>
      <OrganizationFilters
        organization={organization}
        value={organizationFilter}
        onChange={setOrganizationFilter}
      />
      <label>
        Status
        <select
          aria-label="Task status filter"
          value={taskStatus}
          onChange={(e) =>
            setTaskStatus(e.target.value as SavedViewState["status"])
          }
        >
          <option value="active">Active</option>
          <option value="all">All</option>
          <option value="backlog">Backlog</option>
          <option value="open">Open</option>
          <option value="in_progress">In progress</option>
          <option value="in_review">In review</option>
          <option value="waiting">Waiting</option>
          <option value="deferred">Deferred</option>
          <option value="cancelled">Cancelled</option>
          <option value="completed">Completed</option>
        </select>
      </label>
      <label>
        Project
        <select
          aria-label="Project filter"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
        >
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.name}>
              {p.name}
              {p.archived ? " (archived)" : ""}
            </option>
          ))}
        </select>
      </label>
      <label>
        Assignee
        <select
          aria-label="Assignee filter"
          value={taskFilters.assignee}
          onChange={(e) =>
            setTaskFilters({
              ...taskFilters,
              assignee: e.target.value,
            })
          }
        >
          <option value="">Everyone</option>
          {organization.actors.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Work type
        <input
          aria-label="Work type filter"
          value={taskFilters.work_type}
          onChange={(e) =>
            setTaskFilters({
              ...taskFilters,
              work_type: e.target.value,
            })
          }
        />
      </label>
      <label>
        Tag
        <input
          aria-label="Tag filter"
          value={taskFilters.tag}
          onChange={(e) =>
            setTaskFilters({ ...taskFilters, tag: e.target.value })
          }
        />
      </label>
      <label>
        Due from
        <input
          aria-label="Due from filter"
          type="date"
          value={taskFilters.due_from}
          onChange={(e) =>
            setTaskFilters({
              ...taskFilters,
              due_from: e.target.value,
            })
          }
        />
      </label>
      <label>
        Due through
        <input
          aria-label="Due through filter"
          type="date"
          value={taskFilters.due_through}
          onChange={(e) =>
            setTaskFilters({
              ...taskFilters,
              due_through: e.target.value,
            })
          }
        />
      </label>
      <label>
        Sort
        <select
          aria-label="Sort work"
          value={workSort}
          onChange={(e) => setWorkSort(e.target.value as WorkSort)}
        >
          {["priority", "due", "planned", "title", "updated"].map((v) => (
            <option key={v} value={v}>
              {v === "planned" ? "Do date" : humanLabel(v)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Group board
        <select
          aria-label="Group work"
          value={workGroup}
          onChange={(e) => setWorkGroup(e.target.value as WorkGroup)}
        >
          {["status", "project", "assignee"].map((v) => (
            <option key={v} value={v}>
              {humanLabel(v)}
            </option>
          ))}
        </select>
      </label>
      {["all", "calendar", "reminders"].includes(view) && (
        <label>
          Kind
          <select
            aria-label="Work kind filter"
            value={workKind}
            onChange={(e) =>
              setWorkKind(e.target.value as "all" | "task" | "reminder")
            }
          >
            <option value="all">
              {view === "calendar" ? "All items" : "All tasks"}
            </option>
            <option value="task">Tasks</option>
            <option value="reminder">Reminders</option>
          </select>
        </label>
      )}
      <button
        className="btn btn-ghost btn-sm filter-reset"
        onClick={() => {
          setTaskStatus("active");
          setProjectFilter("");
          setOrganizationFilter(emptyFilter);
          setTaskFilters(emptyTaskFilters);
          setWorkKind("all");
          setQuery("");
        }}
      >
        Reset filters
      </button>
    </>
  );
}
