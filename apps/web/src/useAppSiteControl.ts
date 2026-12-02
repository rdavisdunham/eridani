import { useEffect, useRef } from "react";
import { api, post } from "./api";
import { calendarDetailEntry } from "./calendar-navigation";
import { useSiteControl } from "./copilot";
import type { useEditorBridge } from "./editor-control";
import { bridgeInterval } from "./events";
import type { NoteRecord } from "./Notes";
import { blankNote } from "./Notes";
import { emptyFilter, type Organization, type OrganizationFilter } from "./productivity";
import {
  type SavedView,
  type ViewState as SavedViewState,
} from "./saved-views";
import type { ConnectionTab } from "./connection-tabs";
import type { SettingsSection } from "./settings-sections";
import { validateSiteAction } from "./site-validation";
import { isTaskTab } from "./task-presets";
import type {
  Bootstrap,
  CalendarEntry,
  Memory,
  Project,
  Schedule,
  Task,
  UIAction,
  UIContext,
  View,
} from "./types";
import type { VoiceState } from "./voice";
import type { VoiceCoordinator } from "./voice-coordinator";
import { recognitionType } from "./wake-word";
import {
  emptyTaskFilters,
  type TaskFilters,
  type TimelineSpan,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from "./work-views";

export type RecordControlState = {
  nonce: string;
  type_id?: string;
  parent_id?: string;
  layout?: string;
  group?: string;
  record_id?: string;
  record_ids?: string[];
  search_id?: string;
  proposal_id?: string;
  field?: string;
  value?: string;
  status?: string;
  archived?: boolean;
  design?: boolean;
  section?: string;
};

export type UseAppSiteControlDeps = {
  boot: Bootstrap | null;
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  editors: ReturnType<typeof useEditorBridge>;
  organization: Organization;
  organizationTab: "goal" | "project" | "area" | "space" | "actor";
  setOrganizationTab: React.Dispatch<React.SetStateAction<"goal" | "project" | "area" | "space" | "actor">>;
  organizationLayout: WorkLayout;
  setOrganizationLayout: React.Dispatch<React.SetStateAction<WorkLayout>>;
  organizationVisible: string[];
  organizationEditing: boolean;
  setOrganization: React.Dispatch<React.SetStateAction<Organization>>;
  organizationEditor: { kind: "goal" | "project" | "area" | "space" | "actor"; id?: string; sequence: number } | null;
  setOrganizationEditor: React.Dispatch<
    React.SetStateAction<{ kind: "goal" | "project" | "area" | "space" | "actor"; id?: string; sequence: number } | null>
  >;
  projects: Project[];
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  tasks: Task[];
  schedules: Schedule[];
  setSchedules: React.Dispatch<React.SetStateAction<Schedule[]>>;
  memories: Memory[];
  setMemories: React.Dispatch<React.SetStateAction<Memory[]>>;
  filtered: Task[];
  noteVisible: string[];
  workVisible: string[];
  workLayout: WorkLayout;
  setWorkLayout: React.Dispatch<React.SetStateAction<WorkLayout>>;
  workSort: WorkSort;
  setWorkSort: React.Dispatch<React.SetStateAction<WorkSort>>;
  workGroup: WorkGroup;
  setWorkGroup: React.Dispatch<React.SetStateAction<WorkGroup>>;
  timelineDate: string;
  setTimelineDate: React.Dispatch<React.SetStateAction<string>>;
  timelineSpan: TimelineSpan;
  setTimelineSpan: React.Dispatch<React.SetStateAction<TimelineSpan>>;
  today: string;
  settingsSection: SettingsSection;
  setSettingsSection: React.Dispatch<React.SetStateAction<SettingsSection>>;
  setConnectionTab: React.Dispatch<React.SetStateAction<ConnectionTab>>;
  noteListId: string;
  setNoteListId: React.Dispatch<React.SetStateAction<string>>;
  notesMode: "keyword" | "semantic";
  setNotesMode: React.Dispatch<React.SetStateAction<"keyword" | "semantic">>;
  showArchived: boolean;
  setShowArchived: React.Dispatch<React.SetStateAction<boolean>>;
  taskFilters: TaskFilters;
  setTaskFilters: React.Dispatch<React.SetStateAction<TaskFilters>>;
  taskStatus: SavedViewState["status"];
  setTaskStatus: React.Dispatch<React.SetStateAction<SavedViewState["status"]>>;
  projectFilter: string;
  setProjectFilter: React.Dispatch<React.SetStateAction<string>>;
  organizationFilter: OrganizationFilter;
  setOrganizationFilter: React.Dispatch<React.SetStateAction<OrganizationFilter>>;
  workKind: "all" | "task" | "reminder";
  setWorkKind: React.Dispatch<React.SetStateAction<"all" | "task" | "reminder">>;
  query: string;
  setQuery: React.Dispatch<React.SetStateAction<string>>;
  collectionContext: Record<string, string | number | null>;
  setRecordControl: React.Dispatch<React.SetStateAction<RecordControlState | undefined>>;
  setTodayList: React.Dispatch<React.SetStateAction<boolean>>;
  applySavedView: (value: SavedViewState) => void;
  savedViewState: SavedViewState;
  setSavedViewRevision: React.Dispatch<React.SetStateAction<number>>;
  selectedTaskIds: string[];
  pendingSelection: React.MutableRefObject<string[] | null>;
  setSelectionRequest: React.Dispatch<React.SetStateAction<number>>;
  calendarDay: string;
  setCalendarDay: React.Dispatch<React.SetStateAction<string>>;
  calendarMode: "month" | "week" | "day";
  setCalendarMode: React.Dispatch<React.SetStateAction<"month" | "week" | "day">>;
  setHighlight: React.Dispatch<React.SetStateAction<string | null>>;
  openCalendarEntry: (entry: CalendarEntry) => void;
  openTaskCard: (task: Task) => void;
  createTask: (date?: string) => void;
  openRemoteaRun: (run: string | null) => void;
  openRunId: string | null;
  setMeetingSource: React.Dispatch<React.SetStateAction<string | null>>;
  activityOpen: boolean;
  setActivityOpen: React.Dispatch<React.SetStateAction<boolean>>;
  companion: boolean;
  setCompanion: React.Dispatch<React.SetStateAction<boolean>>;
  mobile: boolean;
  setSidebar: React.Dispatch<React.SetStateAction<boolean>>;
  selected: Task | null;
  reminder: boolean;
  scheduleEditor: { schedule: Schedule | null; date?: string; task?: Task | null } | null;
  setScheduleEditor: React.Dispatch<
    React.SetStateAction<{ schedule: Schedule | null; date?: string; task?: Task | null } | null>
  >;
  editingMemory: Memory | null;
  setEditingMemory: React.Dispatch<React.SetStateAction<Memory | null>>;
  noteEditor: NoteRecord | null;
  setNoteEditor: React.Dispatch<React.SetStateAction<NoteRecord | null>>;
  googleEvent: CalendarEntry | null;
  setGoogleEvent: React.Dispatch<React.SetStateAction<CalendarEntry | null>>;
  bulkEditor: Task[] | null;
  setBulkEditor: React.Dispatch<React.SetStateAction<Task[] | null>>;
  calendarDetail: CalendarEntry | null;
  setCalendarDetail: React.Dispatch<React.SetStateAction<CalendarEntry | null>>;
  voiceName: string;
  setVoiceName: React.Dispatch<React.SetStateAction<string>>;
  voiceState: VoiceState | null;
  wakeEnabled: boolean;
  coordinator: React.MutableRefObject<VoiceCoordinator | null>;
  density: "compact" | "comfortable";
  setDensity: React.Dispatch<React.SetStateAction<"compact" | "comfortable">>;
  thinking: boolean;
  activeWork: number;
  setError: (message: string) => void;
};

export function useAppSiteControl(deps: UseAppSiteControlDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const uiResults = useRef<
    { id: string; status: string; message?: string; data?: unknown }[]
  >([]);
  const syncUIRef = useRef<() => Promise<void>>(async () => {});
  const displayedActions = useRef(new Set<string>());

  async function applyAction(
    action: UIAction,
  ): Promise<Record<string, unknown> | void> {
    const d = depsRef.current;
    validateSiteAction(action, d.view, d.organization, d.organizationTab);
    if (action.kind === "editor") return d.editors.act(action);
    if (action.kind === "device") {
      if (
        action.voice !== undefined &&
        (!d.boot?.voice_options.live?.voices.includes(action.voice) ||
          (!!d.voiceState && !d.voiceState.closed))
      ) {
        throw new Error(
          "Choose an available Live voice after the current voice session ends.",
        );
      }
      if (action.wake_enabled && !recognitionType()) {
        throw new Error("Wake word is unavailable in this browser.");
      }
      if (action.voice !== undefined) {
        d.setVoiceName(action.voice);
        localStorage.setItem("eri-voice-live", action.voice);
      }
      if (action.wake_enabled !== undefined) {
        await d.coordinator.current?.enable(action.wake_enabled);
      }
      if (action.density !== undefined) d.setDensity(action.density);
      return {
        outcome: "device_preferences_updated",
        saved:
          action.wake_enabled === undefined
            ? true
            : (d.coordinator.current?.preferenceSaved ?? false),
      };
    }
    const kind = action.kind ?? "show";
    if (kind === "activity") {
      if (action.mode === "open" && d.editors.current()?.mode === "edit") {
        throw new Error("Finish or close the current draft before opening Activity.");
      }
      if (d.editors.current()?.auto_save) await d.editors.current()?.beforeLeave?.();
      if (action.mode === "open") d.setCalendarDetail(null);
      d.setActivityOpen(action.mode === "open");
      return;
    }
    if (kind === "chat") {
      d.setCompanion(action.mode === "auto" ? !d.mobile : action.mode === "open");
      return;
    }
    const currentEditor = d.editors.current();
    if (currentEditor?.auto_save) await currentEditor.beforeLeave?.();
    if (
      (currentEditor && currentEditor.mode !== "detail") ||
      (!currentEditor &&
        (d.selected ||
          d.reminder ||
          d.scheduleEditor ||
          d.organizationEditing ||
          d.editingMemory ||
          d.noteEditor ||
          d.googleEvent ||
          d.bulkEditor))
    ) {
      throw new Error("An editor is open. Save or close it before changing pages.");
    }
    if (currentEditor?.mode === "detail") await d.editors.act({ operation: "close" });
    d.setCalendarDetail(null);
    if (kind === "records") {
      d.setView("organize");
      d.setOrganizationEditor(null);
      d.setRecordControl({
        nonce: action.id,
        type_id: action.type_id,
        parent_id: action.parent_id,
        layout: action.layout,
        group: action.record_group,
        record_id: action.record_id,
        record_ids: action.record_ids,
        search_id: action.search_id,
        proposal_id: action.proposal_id,
        field: action.field,
        value: action.value,
      });
      if (action.record_ids !== undefined) {
        d.setQuery("");
        d.setRecordControl((c) =>
          c ? { ...c, status: "all", parent_id: "", field: "", value: "", type_id: "" } : c,
        );
      }
      return { outcome: "collection_opened", record_id: action.record_id ?? null };
    }
    if (kind === "saved_view") {
      const collection = await api<{ items: SavedView[] }>("/task-views");
      if (action.view_operation === "list") return { items: collection.items };
      const saved = collection.items.find((v) => v.id === action.saved_view_id);
      if (action.view_operation === "load") {
        if (!saved) throw new Error("That saved view is unavailable.");
        d.applySavedView(saved.state);
        return { outcome: "view_loaded", name: saved.name };
      }
      if (action.view_operation === "delete") {
        if (!saved) throw new Error("That saved view is unavailable.");
        const result = await post("/task-views/remove", {
          id: saved.id,
          expected_revision: saved.revision,
        });
        d.setSavedViewRevision((n) => n + 1);
        return { outcome: "view_deleted", result };
      }
      if (!isTaskTab(d.view)) throw new Error("Open Tasks before saving a task view.");
      if (!action.view_name?.trim()) throw new Error("Give the saved view a name.");
      const result = await post("/task-views", {
        id: action.id.slice(-36),
        name: action.view_name,
        expected_revision: 0,
        state: d.savedViewState,
      });
      d.setSavedViewRevision((n) => n + 1);
      return { outcome: "view_saved", result };
    } else if (kind === "workspace") {
      const target = action.view ?? d.view;
      if (action.view === "today") d.setTodayList(!!(action.layout || action.sort || action.group_by));
      if (
        action.layout &&
        !["all", "inbox", "today", "week", "organize"].includes(target)
      ) {
        throw new Error(
          "List, board and timeline layouts are available in Tasks and Projects.",
        );
      }
      if (action.organization_tab && target !== "organize") {
        throw new Error("Organization tabs belong to Projects.");
      }
      if (action.note_list_id !== undefined && target !== "notes") {
        throw new Error("Choose Notes for a list.");
      }
      if (action.note_list_id && action.note_list_id !== "uncategorized") {
        const lists = await api<{ items: { id: string }[] }>("/note-lists");
        if (!lists.items.some((l) => l.id === action.note_list_id)) {
          throw new Error("That list is unavailable.");
        }
      }
      if (action.notes_mode && target !== "notes") {
        throw new Error("Choose Notes for note search mode.");
      }
      if (action.settings_section && target !== "settings") {
        throw new Error("Choose Settings for that section.");
      }
      if (action.layout) {
        if (target === "organize") {
          d.setRecordControl({ nonce: crypto.randomUUID(), layout: action.layout });
          if (action.layout !== "tree" && action.layout !== "browse" && action.layout !== "atlas") {
            d.setOrganizationLayout(action.layout);
          }
        } else {
          if (action.layout === "tree" || action.layout === "browse" || action.layout === "atlas") {
            throw new Error("Browse, Atlas and Structure layouts belong to Organization.");
          }
          d.setWorkLayout(action.layout);
        }
      }
      if (action.sort) d.setWorkSort(action.sort);
      if (action.group_by) d.setWorkGroup(action.group_by);
      if (action.timeline_date) d.setTimelineDate(action.timeline_date);
      if (action.timeline_span) d.setTimelineSpan(action.timeline_span);
      if (action.organization_tab) d.setOrganizationTab(action.organization_tab);
      if (action.show_archived !== undefined) d.setShowArchived(action.show_archived);
      if (action.notes_mode) d.setNotesMode(action.notes_mode);
      if (action.note_list_id !== undefined) d.setNoteListId(action.note_list_id);
      if (action.settings_section) d.setSettingsSection(action.settings_section);
      d.setView(target);
    } else if (kind === "select") {
      const ids = action.task_ids ?? [];
      if (ids.some((id) => !d.tasks.some((t) => t.id === id))) {
        throw new Error("Some tasks are no longer available. Refresh the workspace.");
      }
      d.setView("all");
      d.setQuery("");
      d.setTaskStatus("all");
      d.setProjectFilter("");
      d.setOrganizationFilter(emptyFilter);
      d.setTaskFilters(emptyTaskFilters);
      d.setWorkKind("task");
      d.setWorkLayout("list");
      d.pendingSelection.current = ids;
      d.setSelectionRequest((n) => n + 1);
    } else if (kind === "calendar") {
      const day = action.date ?? "";
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        isNaN(Date.parse(day + "T12:00:00Z")) ||
        new Date(day + "T12:00:00Z").toISOString().slice(0, 10) !== day
      ) {
        throw new Error("Choose a valid calendar date.");
      }
      if (
        action.entity_id &&
        !d.tasks.some((t) => t.id === action.entity_id) &&
        !d.schedules.some((s) => s.id === action.entity_id)
      ) {
        try {
          await api("/planning/" + encodeURIComponent(action.entity_id));
        } catch {
          await api("/calendar/events/" + encodeURIComponent(action.entity_id));
        }
      }
      d.setHighlight(action.entity_id ?? null);
      d.setCalendarDay(day);
      if (action.calendar_view || action.entity_id) {
        d.setCalendarMode(action.calendar_view ?? "day");
      }
      d.setView("calendar");
      d.setQuery("");
      d.setTaskStatus("all");
      d.setProjectFilter("");
      d.setOrganizationFilter(emptyFilter);
      d.setTaskFilters(emptyTaskFilters);
      d.setWorkKind("all");
      if (action.open_details && action.entity_id) {
        const data = await api<{ items: CalendarEntry[] }>(
          "/calendar?start=" +
            day +
            "&end=" +
            new Date(Date.parse(day + "T12:00:00Z") + 86400000)
              .toISOString()
              .slice(0, 10) +
            "&timezone=" +
            encodeURIComponent(d.boot?.preferences.timezone ?? "America/Chicago"),
        );
        d.openCalendarEntry(
          calendarDetailEntry(data.items, action.entity_id, action.calendar_entry_id),
        );
      }
    } else if (kind === "search") {
      d.setQuery(action.query ?? "");
      d.setTaskStatus("all");
      d.setProjectFilter("");
      d.setOrganizationFilter(emptyFilter);
      d.setTaskFilters(emptyTaskFilters);
      d.setWorkKind("all");
      const target = action.view ?? "all";
      if (target === "settings") {
        const phrase = (action.query ?? "").toLowerCase();
        if (/linear/.test(phrase)) d.setConnectionTab("linear");
        else if (/google|calendar/.test(phrase)) d.setConnectionTab("google");
        d.setSettingsSection(
          /shar|invit|member|account|permission/.test(phrase)
            ? "sharing"
            : /voice|wake|sound/.test(phrase)
              ? "voice"
              : /notification|quiet|reminder|summary/.test(phrase)
                ? "notifications"
                : /routing|organization|work hours|filing|rule/.test(phrase)
                  ? "organization"
                  : /google|calendar|linear|integration/.test(phrase)
                    ? "integrations"
                    : /memory|history|privacy|learning/.test(phrase)
                      ? "privacy"
                      : /model|agent|backup|export|budget|cost|system/.test(phrase)
                        ? "system"
                        : "profile",
        );
      }
      d.setView(target);
    } else if (kind === "filter") {
      const from = action.due_from ?? d.taskFilters.due_from;
      const through = action.due_through ?? d.taskFilters.due_through;
      if (from && through && from > through) {
        throw new Error("Due-from must be on or before due-through.");
      }
      d.setView(
        action.view ??
          ([
            "all",
            "calendar",
            "reminders",
            "today",
            "inbox",
            "week",
            "notes",
            "organize",
          ].includes(d.view)
            ? d.view
            : "all"),
      );
      if (action.status !== undefined) d.setTaskStatus(action.status);
      if (
        action.space_id !== undefined ||
        action.area_id !== undefined ||
        action.goal_id !== undefined
      ) {
        d.setOrganizationFilter((current) => ({
          space: action.space_id ?? current.space,
          area: action.area_id ?? current.area,
          goal: action.goal_id ?? current.goal,
        }));
      }
      if (action.project_id !== undefined) {
        const project = d.projects.find((p) => p.id === action.project_id);
        if (action.project_id && !project) {
          throw new Error(
            "That project is unavailable. Read current organization records.",
          );
        }
        d.setProjectFilter(project?.name ?? "");
      } else if (action.project !== undefined) {
        if (action.project && !d.projects.some((p) => p.name === action.project)) {
          throw new Error("That project is unavailable.");
        }
        d.setProjectFilter(action.project);
      }
      d.setTaskFilters((current) => ({
        assignee: action.assignee ?? current.assignee,
        work_type: action.work_type ?? current.work_type,
        tag: action.tag ?? current.tag,
        due_from: action.due_from ?? current.due_from,
        due_through: action.due_through ?? current.due_through,
      }));
      if (action.work_kind !== undefined) d.setWorkKind(action.work_kind);
    } else if (kind === "form") {
      if (
        ["goal", "project", "space", "area", "actor"].includes(action.form ?? "")
      ) {
        d.setView("organize");
        d.setOrganizationEditor({
          kind: action.form as "goal" | "project" | "space" | "area" | "actor",
          id: action.entity_id ?? undefined,
          sequence: Date.now(),
        });
      } else if (action.form === "reminder") {
        d.setScheduleEditor({
          schedule: action.entity_id
            ? await api<Schedule>(
                "/schedules/" + encodeURIComponent(action.entity_id),
              )
            : null,
        });
      } else if (action.form === "note") {
        d.setView("notes");
        d.setNoteEditor(
          action.entity_id
            ? await api<NoteRecord>(
                "/notes/" + encodeURIComponent(action.entity_id),
              )
            : blankNote(),
        );
      } else if (action.form === "event" || action.form === "google_event") {
        if (action.entity_id) {
          const detail = await api<Record<string, unknown>>(
            (action.form === "event" ? "/planning/" : "/calendar/events/") +
              encodeURIComponent(action.entity_id),
          );
          const fields = (detail.fields ?? detail) as Record<string, unknown>;
          d.setGoogleEvent({
            id: action.entity_id,
            entity_id: action.entity_id,
            kind:
              action.form === "google_event"
                ? "google"
                : detail.kind === "block"
                  ? "block"
                  : "event",
            title: String(fields.title ?? fields.summary ?? ""),
            date: d.calendarDay || d.today,
            at: null,
            status: "active",
            project_id: null,
            task_id: typeof detail.task_id === "string" ? detail.task_id : null,
            revision: Number(detail.revision ?? 1),
            projected: false,
            notification_id: null,
            recurring: !!detail.recurring,
            occurrence_start:
              typeof detail.occurrence_start === "string"
                ? detail.occurrence_start
                : undefined,
          });
        } else {
          d.setGoogleEvent({
            id: "new",
            entity_id: "new",
            kind: action.form === "google_event" ? "google" : "event",
            title: "",
            date: d.calendarDay || d.today,
            at: null,
            status: "active",
            project_id: null,
            task_id: null,
            revision: 1,
            projected: false,
            notification_id: null,
          });
        }
      } else if (action.form === "bulk") {
        const chosen = d.tasks.filter((t) => d.selectedTaskIds.includes(t.id));
        if (!chosen.length) {
          throw new Error("Select tasks before opening their bulk editor.");
        }
        d.setBulkEditor(chosen);
      } else if (action.form === "memory") {
        const memory = d.memories.find((m) => m.id === action.entity_id);
        if (!memory) {
          throw new Error(
            "Open Memory and choose a visible memory before correcting it.",
          );
        }
        d.setEditingMemory(memory);
      } else {
        d.setView("all");
        if (action.entity_id) {
          d.openTaskCard(
            await api<Task>("/tasks/" + encodeURIComponent(action.entity_id)),
          );
        } else {
          d.createTask();
        }
      }
    } else {
      if (
        action.entity_id &&
        !["all", "organize", "notes", "reminders", "memory", "remotea"].includes(
          action.view ?? "",
        )
      ) {
        throw new Error(
          "Choose Tasks, Projects & goals, Notes, Task alerts, Memory or remotea to open a record.",
        );
      }
      d.setQuery("");
      d.setTaskStatus("all");
      d.setProjectFilter("");
      d.setOrganizationFilter(emptyFilter);
      d.setTaskFilters(emptyTaskFilters);
      d.setWorkKind("all");
      d.setView(action.view ?? "today");
      if (action.view === "meetings") d.setMeetingSource(null);
      if (action.entity_id && action.view === "all") {
        d.openTaskCard(
          await api<Task>("/tasks/" + encodeURIComponent(action.entity_id)),
        );
      } else if (action.entity_id && action.view === "organize") {
        const current = await api<Organization>("/organization");
        if (
          ![
            ...current.spaces,
            ...current.areas,
            ...current.goals,
            ...current.projects,
            ...current.actors,
          ].some((row) => row.id === action.entity_id)
        ) {
          throw new Error("That organization record is no longer available.");
        }
        d.setOrganization(current);
        d.setProjects(current.projects);
        d.setHighlight(action.entity_id);
      } else if (action.entity_id && action.view === "notes") {
        d.setNoteEditor(
          await api<NoteRecord>(
            "/notes/" + encodeURIComponent(action.entity_id),
          ),
        );
      } else if (action.entity_id && action.view === "memory") {
        const data = await api<{ items: Memory[] }>("/memory?q=");
        const found = data.items.find((m) => m.id === action.entity_id);
        if (!found) throw new Error("That memory is unavailable. Search Memory first.");
        d.setMemories(data.items);
        d.setEditingMemory(found);
      } else if (action.entity_id && action.view === "reminders") {
        const record = await api<Schedule>(
          "/schedules/" + encodeURIComponent(action.entity_id),
        );
        d.setSchedules((items) => [
          ...items.filter((item) => item.id !== record.id),
          record,
        ]);
        d.setHighlight(record.id);
      } else if (action.entity_id && action.view === "remotea") {
        await api("/remotea/runs/" + encodeURIComponent(action.entity_id));
        d.setView("remotea");
        d.openRemoteaRun(action.entity_id);
      }
    }
    d.setError("");
    d.setSidebar(false);
    if (d.mobile) d.setCompanion(false);
  }

  async function showActions(actions: UIAction[] = []) {
    for (const action of actions) {
      if (displayedActions.current.has(action.id)) continue;
      displayedActions.current.add(action.id);
      try {
        const result = (await runSiteControl(action)) as
          | { data?: unknown }
          | undefined;
        uiResults.current.push({
          id: action.id,
          status: "displayed",
          data: result?.data,
        });
      } catch (e) {
        const message = (e as Error).message;
        uiResults.current.push({ id: action.id, status: "failed", message });
        depsRef.current.setError(message);
      }
    }
  }

  const uiContext: UIContext = {
    layout:
      deps.view === "organize"
        ? deps.organizationEditor
          ? deps.organizationLayout
          : ((deps.collectionContext.layout ?? "browse") as "browse" | "atlas" | "tree" | WorkLayout)
        : deps.workLayout,
    sort: deps.workSort,
    group_by: deps.workGroup,
    timeline_date: deps.timelineDate || deps.today,
    timeline_span: deps.timelineSpan,
    organization_tab: deps.organizationTab,
    settings_section: deps.settingsSection,
    note_list_id: deps.noteListId,
    notes_mode: deps.notesMode,
    show_archived: deps.showArchived,
    ...deps.taskFilters,
    editor: deps.editors.summary,
    device_preferences: {
      voice: deps.voiceName,
      voices: deps.boot?.voice_options.live?.voices ?? [],
      wake_enabled: deps.wakeEnabled,
      wake_supported: !!recognitionType(),
      density: deps.density,
    },
    view: deps.view,
    activity_open: deps.activityOpen,
    collection: deps.collectionContext,
    chat_open: deps.companion,
    mobile: deps.mobile,
    voice_active: !!deps.voiceState && !deps.voiceState.closed,
    query: deps.query.slice(0, 300),
    selected_task_id:
      deps.calendarDetail?.kind === "task"
        ? deps.calendarDetail.entity_id
        : deps.selected?.id === "new"
          ? null
          : (deps.selected?.id ?? null),
    selected_schedule_id: deps.scheduleEditor?.schedule?.id ?? null,
    open_run_id: deps.openRunId,
    selected_task_ids: deps.selectedTaskIds
      .filter((id) => deps.tasks.some((t) => t.id === id))
      .slice(0, 100),
    selected_calendar_event_id:
      deps.calendarDetail?.entity_id ??
      (deps.googleEvent?.kind === "google" ? deps.googleEvent.entity_id : null),
    selected_note_id:
      deps.noteEditor?.id === "new" ? null : (deps.noteEditor?.id ?? null),
    calendar_date: deps.calendarDay || undefined,
    calendar_view: deps.calendarMode,
    space_id: deps.organizationFilter.space,
    area_id: deps.organizationFilter.area,
    goal_id: deps.organizationFilter.goal,
    work_kind: deps.view === "reminders" ? "reminder" : deps.workKind,
    visible_ids: (
      deps.view === "questions"
        ? []
        : deps.view === "organize"
          ? deps.organizationVisible
          : deps.view === "notes"
            ? deps.noteVisible
            : ["all", "calendar", "reminders", "today", "inbox", "week"].includes(deps.view)
              ? deps.workVisible
              : (deps.view === "reminders"
                  ? deps.schedules
                  : deps.view === "memory"
                    ? deps.memories
                    : deps.filtered
                ).map((item) => item.id)
    ).slice(0, 60),
    task_status: deps.taskStatus,
    project: deps.projectFilter,
  };

  const runSiteControl = useSiteControl(uiContext, applyAction, !!deps.boot);
  syncUIRef.current = async () => {
    const acknowledged = [...uiResults.current];
    const response = await post<{ actions: UIAction[] }>("/ui/sync", {
      context: uiContext,
      results: acknowledged,
    });
    uiResults.current = uiResults.current.filter(
      (r) => !acknowledged.includes(r),
    );
    await showActions(response.actions);
  };

  const bridgeActive =
    deps.thinking ||
    deps.activeWork > 0 ||
    (!!deps.voiceState && !deps.voiceState.closed);
  const bridgeInFlight = useRef(false);
  useEffect(() => {
    if (!deps.boot) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const interval = () => bridgeInterval(bridgeActive, document.hidden);
    const schedule = (wait: number) => {
      if (timer) clearTimeout(timer);
      if (!stopped) timer = setTimeout(sync, wait);
    };
    const sync = async () => {
      if (bridgeInFlight.current) return schedule(interval());
      bridgeInFlight.current = true;
      let failed = false;
      try {
        await syncUIRef.current();
      } catch {
        failed = true;
      } finally {
        bridgeInFlight.current = false;
        schedule(!failed && uiResults.current.length ? 0 : interval());
      }
    };
    const visibility = () => {
      if (!document.hidden) void sync();
      else schedule(interval());
    };
    document.addEventListener("visibilitychange", visibility);
    void sync();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [!!deps.boot, bridgeActive]);

  return {
    applyAction,
    showActions,
    syncUI: () => syncUIRef.current(),
  };
}
