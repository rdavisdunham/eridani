import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  CalendarPlus,
  Check,
  Clock3,
  ListFilter,
  Plus,
  Search,
  Shield,
  SquareTerminal,
  X,
} from "lucide-react";
import { api, ApiError, isOutage, post, SESSION_EXPIRED, setCsrf } from "./api";
import { ActivityPanel, type ActionChange } from "./Activity";
import { FooterStatus, NotificationBell } from "./app-chrome";
import { useAppHistory } from "./app-history";
import { AppDialogs } from "./AppDialogs";
import { AppSettingsView } from "./AppSettingsView";
import { AppSidebar, MobileTabBar } from "./AppSidebar";
import { BugReportButton } from "./BugReport";
import { recordNavigation } from "./bug-report";
import { ChatLauncher } from "./chat-focus";
import { CompanionPanel, VoiceDock } from "./CompanionPanel";
import { dayInZone } from "./components";
import { reportUnreachable } from "./connectivity";
import { readConnectionTab, type ConnectionTab } from "./connection-tabs";
import { meetingsAvailable } from "./context/context-api";
import { linkedId } from "./context/context-model";
import { useEditorBridge } from "./editor-control";
import { ErrorBoundary } from "./ErrorBoundary";
import { FinishedToday } from "./FinishedToday";
import { useListFinish } from "./list-finish";
import { LoginScreen } from "./LoginScreen";
import { DevicePairView } from "./DevicePairView";
import { MemoryView } from "./MemoryView";
import type { NeedsYouOpen } from "./needs-you-model";
import { blankNote, NotesPage, type NoteRecord } from "./Notes";
import { NotificationsView } from "./NotificationsView";
import { Onboarding } from "./Onboarding";
import { OutageBanner, OutageScreen, useReachable } from "./Outage";
import {
  emptyFilter,
  emptyOrganization,
  matchesOrganization,
  scheduledBy,
  type Organization,
} from "./productivity";
import { ProductivityPage } from "./Productivity";
import { ensurePushSubscription, watchPushSubscription } from "./push-subscription";
import { Questions } from "./Questions";
import { QuickCapture } from "./QuickLists";
import { readRecordLink, RecordNavigator, type LinkedRecord } from "./record-links";
import { useRemotea, useRemoteaActions } from "./remotea-context";
import { runsBadge } from "./remotea-model";
import { revealSetup } from "./remotea-setup";
import { RunPanel } from "./RunPanel";
import { RunsPanel } from "./RunsPanel";
import {
  readView,
  viewLink,
  viewStateSchema,
  type ViewState as SavedViewState,
} from "./saved-views";
import { readSettingsSection, type SettingsSection } from "./settings-sections";
import { setupEstablished, typesFieldsRequest } from "./setup-model";
import "./shell.css";
import { StructureWorkspace } from "./Structure";
import { mergeFinishedTasks } from "./task-finished";
import { initialView, isTaskTab, type TaskTab } from "./task-presets";
import { TaskCardHostContext } from "./TaskCardSections";
import { TaskTabs } from "./TaskTabs";
import { Today } from "./Today";
import type {
  Bootstrap,
  CalendarEntry,
  Memory,
  Notice,
  Project,
  Schedule,
  Task,
  TodayBoxData,
  UIAction,
  View,
} from "./types";
import { useAppSiteControl, type RecordControlState } from "./useAppSiteControl";
import { useChatSession } from "./useChatSession";
import { useSetupFlow } from "./useSetupFlow";
import { useVoiceSession } from "./useVoiceSession";
import { useWorkspaceBootstrap } from "./useWorkspaceBootstrap";
import { useWorkspaceMutations } from "./useWorkspaceMutations";
import type { Voice, VoiceState } from "./voice";
import {
  BrandMark,
  COMPACT_MAX_WIDTH,
  humanLabel,
  matchesMaxWidth,
  NARROW_MAX_WIDTH,
  PHONE_MAX_WIDTH,
  Popover,
  useBodyLock,
  useMaxWidth,
} from "./ux";
import {
  emptyTaskFilters,
  matchesTaskFilters,
  type TimelineSpan,
  type WorkGroup,
  type WorkLayout,
  type WorkSort,
} from "./work-views";
import { WorkFilterFields } from "./WorkFilterFields";
import { Workspace } from "./Workspace";

// Heavy views and dialogs that most sessions never open load on demand (and are
// prefetched once the app is idle so opening them stays instant).
const viewChunks = {
  calendarDetails: () => import("./CalendarDetails"),
  googleEvent: () => import("./GoogleEventDialog"),
  planning: () => import("./PlanningDialog"),
  linear: () => import("./Linear"),
  bots: () => import("./BotSettings"),
  preferences: () => import("./PlannerPreferences"),
  remotea: () => import("./Remotea"),
  meetings: () => import("./context/Meetings"),
};
const Remotea = lazy(() => viewChunks.remotea().then((m) => ({ default: m.Remotea })));
const Meetings = lazy(() => viewChunks.meetings().then((m) => ({ default: m.Meetings })));
// The person page (D4).
const PersonPage = lazy(() => import("./context/PersonPage").then((m) => ({ default: m.PersonPage })));
const NeedsYouPage = lazy(() => import("./NeedsYou").then((m) => ({ default: m.NeedsYouPage })));

export default function App() {
  const editors = useEditorBridge();
  const initialRecord = useRef(readRecordLink(location.search));
  const recordOpened = useRef(false);
  const [linkWorkspace, setLinkWorkspace] = useState<string | null>(null);
  const initialSavedView = useRef(readView(location.search)).current;
  const [workLayout, setWorkLayout] = useState<WorkLayout>(
    initialSavedView?.layout ?? "list",
  );
  const [workSort, setWorkSort] = useState<WorkSort>(
    initialSavedView?.sort ?? "priority",
  );
  const [workGroup, setWorkGroup] = useState<WorkGroup>(
    initialSavedView?.group ?? "status",
  );
  const [taskFilters, setTaskFilters] = useState(
    initialSavedView
      ? {
          assignee: initialSavedView.assignee,
          work_type: initialSavedView.work_type,
          tag: initialSavedView.tag,
          due_from: initialSavedView.due_from,
          due_through: initialSavedView.due_through,
        }
      : emptyTaskFilters,
  );
  const [timelineDate, setTimelineDate] = useState(
    initialSavedView?.timeline_date ?? "",
  );
  const [timelineSpan, setTimelineSpan] = useState<TimelineSpan>(
    initialSavedView?.timeline_span ?? (matchesMaxWidth(NARROW_MAX_WIDTH) ? 14 : 30),
  );
  const [organizationTab, setOrganizationTab] = useState<
    "goal" | "project" | "area" | "space" | "actor"
  >("project");
  const [organizationLayout, setOrganizationLayout] =
    useState<WorkLayout>("list");
  const [organizationVisible, setOrganizationVisible] = useState<string[]>([]);
  const [organizationEditor, setOrganizationEditor] = useState<{
    kind: "goal" | "project" | "area" | "space" | "actor";
    id?: string;
    sequence: number;
  } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [noteListId, setNoteListId] = useState(() => new URLSearchParams(location.search).get("note_list") ?? "");
  const [notesMode, setNotesMode] = useState<"keyword" | "semantic">("keyword");
  const [collectionContext, setCollectionContext] = useState<Record<string, string | number | null>>({});
  const [recordControl, setRecordControl] = useState<RecordControlState | undefined>(() => {
    const q = new URLSearchParams(location.search);
    if (q.get("view") !== "organize") return undefined;
    return {
      nonce: "initial",
      parent_id: q.get("home") ?? "",
      layout: ["browse", "atlas", "tree", "list", "board", "timeline"].includes(q.get("layout") ?? "") ? q.get("layout")! : "browse",
      section: q.get("contents") ?? (q.get("home") ? "all" : "groups"),
    };
  });
  const [taskRecordControl, setTaskRecordControl] = useState<typeof recordControl>();
  useEffect(() => {
    const open = (e: Event) => {
      setView("organize");
      setOrganizationEditor(null);
      setRecordControl({ nonce: crypto.randomUUID(), record_id: (e as CustomEvent).detail.id });
    };
    window.addEventListener("eri-open-custom-record", open);
    return () => window.removeEventListener("eri-open-custom-record", open);
  }, []);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(() => {
    const params = new URLSearchParams(location.search), section = params.get("section");
    if (section) return readSettingsSection(section);
    return params.has("sharing") ? "sharing" : params.has("google") ? "integrations" : "profile";
  });
  const [connectionTab, setConnectionTab] = useState<ConnectionTab>(() => readConnectionTab(new URLSearchParams(location.search)));
  const [density, setDensity] = useState<"compact" | "comfortable">(() =>
    localStorage.getItem("eri-density") === "comfortable" ? "comfortable" : "compact",
  );
  useEffect(() => {
    localStorage.setItem("eri-density", density);
  }, [density]);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  // The first load could not reach the API (network or 5xx): show "Can't reach Eridani", not sign-in.
  const [bootOutage, setBootOutage] = useState(false);
  const bootFailures = useRef(0);
  const reachable = useReachable();
  const [view, setView] = useState<View>(
    () => initialSavedView?.tab ?? initialView(location.search),
  );
  // Deep links ?view=meetings&source=<id> and ?view=person&actor=<id>; kept in the URL by the sync block below.
  const [meetingSource, setMeetingSource] = useState<string | null>(() => linkedId(location.search, "source"));
  const [personActor, setPersonActor] = useState<string | null>(() => linkedId(location.search, "actor"));
  const [meetingsOn, setMeetingsOn] = useState(false);
  const planToday = true; // New tasks on Today and Next 7 days are planned for today.
  const [searchOpen, setSearchOpen] = useState(false);
  const searchLabel = view === "notes" ? "Search notes" : view === "memory" ? "Search memories" : view === "organize" ? "Search organization" : view === "calendar" ? "Search calendar" : view === "notifications" ? "Search notifications" : "Search tasks";
  // View "today" is the Today page; the Tasks page's Today tab shows the same view as a list.
  const [todayList, setTodayList] = useState(() => view === "today" && new URLSearchParams(location.search).get("view") === "tasks");
  useEffect(() => { if (view !== "today") setTodayList(false); }, [view]);
  const dashboard = view === "today" && !todayList;
  const lastTaskTab = useRef<TaskTab>(isTaskTab(view) ? view : "today");
  useEffect(() => {
    if (isTaskTab(view)) lastTaskTab.current = view;
  }, [view]);
  const [calendarDetail, setCalendarDetail] = useState<CalendarEntry | null>(null);
  function openTaskCard(task: Task) {
    setSelected(null);
    setCalendarDetail({
      id: "task-detail:" + task.id,
      entity_id: task.id,
      kind: "task",
      title: task.title,
      date: task.due_date ?? task.planned_date ?? "",
      at: null,
      status: task.status,
      project_id: task.project_id,
      task_id: task.id,
      revision: task.revision,
      projected: false,
      notification_id: null,
    });
  }
  function openCalendarEntry(entry: CalendarEntry) {
    if (entry.kind === "google") setGoogleEvent(entry);
    else setCalendarDetail(entry);
  }
  /** Reserve time for a task: a new calendar work block linked to it. */
  function reserveTime(task: Task) {
    setGoogleEvent({
      id: "new",
      entity_id: "new",
      kind: "block",
      title: "Work block",
      date: task.due_date ?? today,
      at: null,
      status: "active",
      project_id: task.project_id,
      task_id: task.id,
      revision: 1,
      projected: false,
      notification_id: null,
    });
  }
  const [tasks, setTasks] = useState<Task[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [dailyFinished, setDailyFinished] = useState<Task[]>([]);
  const [googleLogin, setGoogleLogin] = useState(false);
  const [pairingLogin, setPairingLogin] = useState(false);
  const [pairCode, setPairCode] = useState<string | null>(() => {
    const raw = new URLSearchParams(location.search).get("pair");
    return raw && /^[A-Za-z0-9-]{4,32}$/.test(raw) ? raw : null;
  });
  const [googleEvent, setGoogleEvent] = useState<CalendarEntry | null>(null);
  const [noteEditor, setNoteEditor] = useState<NoteRecord | null>(null);
  const [noteRevision, setNoteRevision] = useState(0);
  const [noteVisible, setNoteVisible] = useState<string[]>([]);
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
  const [selectingTasks, setSelectingTasks] = useState(false);
  const pendingSelection = useRef<string[] | null>(null);
  const [selectionRequest, setSelectionRequest] = useState(0);
  const [bulkEditor, setBulkEditor] = useState<Task[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [organization, setOrganization] = useState<Organization>(emptyOrganization);
  const [organizationFilter, setOrganizationFilter] = useState(
    initialSavedView
      ? {
          space: initialSavedView.space,
          area: initialSavedView.area,
          goal: initialSavedView.goal,
        }
      : emptyFilter,
  );
  const [organizationEditing, setOrganizationEditing] = useState(false);
  const [calendarDay, setCalendarDay] = useState("");
  const [calendarMode, setCalendarMode] = useState<"month" | "week" | "day">(() => {
    const stored = localStorage.getItem("eri-calendar-view");
    return stored === "week" || stored === "day" ? stored : "month";
  });
  useEffect(() => localStorage.setItem("eri-calendar-view", calendarMode), [calendarMode]);
  const [workKind, setWorkKind] = useState<"all" | "task" | "reminder">(
    initialSavedView?.kind ?? "all",
  );
  const [workVisible, setWorkVisible] = useState<string[]>([]);
  const [scheduleEditor, setScheduleEditor] = useState<{
    schedule: Schedule | null;
    date?: string;
    task?: Task | null;
  } | null>(null);
  const pendingNotices = notices.filter((notice) => !notice.completed_at && notice.category !== "work_result");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [query, setQuery] = useState(initialSavedView?.query ?? "");
  const [quick, setQuick] = useState("");
  const [pair, setPair] = useState("");
  const [taskSearchText, setTaskSearchText] = useState(initialSavedView?.query ?? "");
  useEffect(() => { if (isTaskTab(view)) setTaskSearchText(query); }, [view, query]);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  // Count in-flight foreground operations instead of one shared flag, so overlapping
  // saves cannot clear each other's busy state. Background work never blocks dialogs.
  const [pendingOps, setPendingOps] = useState(0);
  const busy = pendingOps > 0;
  const setBusy = useCallback(
    (on: boolean) => setPendingOps((n) => Math.max(0, n + (on ? 1 : -1))),
    [],
  );
  const [sidebar, setSidebar] = useState(false);
  const [companion, setCompanion] = useState(false);
  const [selected, setSelected] = useState<Task | null>(null);
  const [reminder, setReminder] = useState(false);
  const remotea = useRemotea(), remoteaActions = useRemoteaActions();
  function openRemoteaRun(run: string | null) {
    if (run) remoteaActions.openRun(run); else setView("remotea");
  }
  function openMeeting(source: string | null) { setMeetingSource(source); setView("meetings"); }
  function openPerson(actor: string) { setPersonActor(actor); setView("person"); }
  const openTreeReviewRef = useRef<(id: string) => Promise<void>>(async () => {});
  const setupProposalIdRef = useRef<string | null | undefined>(null);
  function openNeeded(open: NeedsYouOpen) {
    if (open.view === "remotea") return openRemoteaRun(open.run_id ?? null);
    if (open.view === "meetings") return openMeeting(open.source ?? null);
    if (open.view === "activity") { setActivityFocus("attention"); setActivityOpen(true); return; }
    if (open.view === "chat") { setCompanion(true); return; }
    if (open.view === "setup") {
      if (setupProposalIdRef.current) void openTreeReviewRef.current(setupProposalIdRef.current);
      else setCompanion(true);
      return;
    }
    setView(open.view as View);
  }
  useEffect(() => {
    setMeetingsOn(false);
    if (!boot || boot.workspace?.id) return;
    let live = true;
    meetingsAvailable().then((on) => { if (live) setMeetingsOn(on); }).catch(() => {});
    return () => { live = false; };
  }, [boot?.account_id, boot?.workspace?.id]);
  const [activityOpen, setActivityOpen] = useState(() => new URLSearchParams(location.search).get("activity") === "1");
  const [activityFocus, setActivityFocus] = useState<"attention" | undefined>();
  const [runsOpen, setRunsOpen] = useState(false);
  useEffect(() => {
    const colors = boot?.preferences.source_colors ?? {};
    for (const [key, value] of Object.entries({ eridani: "#9edac8", linear: "#e4a261", google: "#e995bd", ...colors })) {
      document.documentElement.style.setProperty("--source-" + key, value);
    }
  }, [boot?.preferences.source_colors]);
  const [taskStatus, setTaskStatus] = useState<SavedViewState["status"]>(
    initialSavedView?.status ?? "active",
  );
  const [projectFilter, setProjectFilter] = useState(
    initialSavedView?.project ?? "",
  );
  const [, setSavedViewRevision] = useState(0);
  const savedViewState: SavedViewState = {
    tab: isTaskTab(view) ? view : "all",
    query,
    status: taskStatus,
    project: projectFilter,
    ...organizationFilter,
    ...taskFilters,
    kind: workKind,
    layout: workLayout,
    sort: workSort,
    group: workGroup,
    timeline_date: timelineDate,
    timeline_span: timelineSpan,
  };
  function applySavedView(value: SavedViewState) {
    setView(value.tab);
    setQuery(value.query);
    setTaskStatus(value.status);
    setProjectFilter(value.project);
    setOrganizationFilter({
      space: value.space,
      area: value.area,
      goal: value.goal,
    });
    setTaskFilters({
      assignee: value.assignee,
      work_type: value.work_type,
      tag: value.tag,
      due_from: value.due_from,
      due_through: value.due_through,
    });
    setWorkKind(value.kind);
    setWorkLayout(value.layout);
    setWorkSort(value.sort);
    setWorkGroup(value.group);
    setTimelineDate(value.timeline_date);
    setTimelineSpan(value.timeline_span);
  }
  const [memoryRevision, setMemoryRevision] = useState(0);
  // The "Needs you" nav count (needs_you.py total), refreshed on the same signals the page listens to.
  const [needsCount, setNeedsCount] = useState(0);
  const personal = !!boot && !boot.workspace?.id;
  useEffect(() => {
    if (!personal) { setNeedsCount(0); return; }
    let live = true, timer: ReturnType<typeof setTimeout> | null = null;
    const loadCount = () => { api<{ total: number }>("/needs-you").then((v) => { if (live) setNeedsCount(v.total); }).catch(() => {}); };
    const soon = () => { if (!timer) timer = setTimeout(() => { timer = null; loadCount(); }, 1000); };
    loadCount();
    const events = ["eri-agents-changed", "eri-context-changed", "eri-work-changed", "eri-voice-drafts-changed"];
    events.forEach((e) => window.addEventListener(e, soon));
    const poll = window.setInterval(() => { if (document.visibilityState === "visible") loadCount(); }, 120_000);
    return () => { live = false; if (timer) clearTimeout(timer); window.clearInterval(poll); events.forEach((e) => window.removeEventListener(e, soon)); };
  }, [personal, memoryRevision, noteRevision]);
  const [editingMemory, setEditingMemory] = useState<Memory | null>(null);
  const mobile = useMaxWidth(COMPACT_MAX_WIDTH);
  const phone = useMaxWidth(PHONE_MAX_WIDTH);
  useBodyLock(mobile && (companion || sidebar || searchOpen));
  const panelSheet = phone && !!remotea.panel.run && !remotea.panel.collapsed;
  useEffect(() => { if (remotea.panel.run && mobile) setCompanion(false); }, [remotea.panel.run, mobile]);
  useEffect(() => { remoteaActions.setEnabled(!!boot?.preferences.remotea_enabled); }, [boot?.preferences.remotea_enabled, remoteaActions]);
  const [highlight, setHighlight] = useState<string | null>(null);
  const workspaceSwitching = useRef(false);

  useEffect(() => {
    if (boot) return;
    let live = true;
    void api<{ google: boolean; pairing: boolean }>("/auth/options")
      .then((d) => { if (live) { setGoogleLogin(d.google); setPairingLogin(d.pairing); } })
      .catch(() => {});
    return () => { live = false; };
  }, [!!boot]);
  useEffect(() => {
    const result = new URLSearchParams(location.search).get("google");
    if (!result) return;
    const cleaned = new URL(location.href);
    cleaned.searchParams.delete("google");
    history.replaceState({}, "", cleaned);
    if (result === "connected") setToast("Google account connected");
    else
      setError(
        (
          {
            cancelled: "Google connection cancelled.",
            permission: "Calendar permission was not granted.",
            account: "Use your linked or invited Google account. If the invitation expired, ask its sender for a new one.",
          } as Record<string, string>
        )[result] ??
          "Google sign-in could not finish. Try again using your invited account.",
      );
  }, []);

  const searchRef = useRef<HTMLInputElement>(null);
  const voiceStopRef = useRef<() => Promise<void> | void>(() => {});
  const coordinatorDisposeRef = useRef<() => Promise<void> | void>(() => {});
  const setupSignalRef = useRef<React.Dispatch<React.SetStateAction<number>>>(() => {});
  const siteControlRef = useRef<{
    syncUI: () => Promise<void>;
    showActions: (actions?: UIAction[]) => Promise<void>;
  }>({ syncUI: async () => {}, showActions: async () => {} });
  const voiceRefBox = useRef<{
    voice: React.MutableRefObject<Voice | null>;
    voiceState: VoiceState | null;
    setVoiceState: React.Dispatch<React.SetStateAction<VoiceState | null>>;
    voiceGeneration: React.MutableRefObject<number>;
  }>({
    voice: { current: null },
    voiceState: null,
    setVoiceState: () => {},
    voiceGeneration: { current: 0 },
  });
  const inSetupRef = useRef(false);
  const retryRefBox = useRef<React.MutableRefObject<null | (() => Promise<void>)>>({ current: null });
  const syncWarningRef = useRef<(message: string) => void>(() => {});

  const chat = useChatSession({
    boot,
    companion,
    setCompanion,
    selectedTaskId: selected?.id ?? null,
    inSetup: inSetupRef.current,
    voice: voiceRefBox.current.voice,
    voiceState: voiceRefBox.current.voiceState,
    setVoiceState: (...args) => voiceRefBox.current.setVoiceState(...args),
    voiceGeneration: voiceRefBox.current.voiceGeneration,
    syncUI: () => siteControlRef.current.syncUI(),
    retryRef: retryRefBox.current,
    setError,
    setSyncWarning: (m) => syncWarningRef.current(m),
    setNoteEditor,
  });

  const handleBootstrapError = useCallback((e: unknown) => {
    if (isOutage(e)) {
      // Not a sign-out: keep the session and retry once the API answers.
      bootFailures.current += 1;
      reportUnreachable();
      setBootOutage(true);
    } else {
      setBootOutage(false);
      if (!(e instanceof ApiError && e.code === "NOT_AUTHORIZED")) {
        setError((e as Error).message);
      }
    }
  }, []);

  const { load, initialize, syncWarning, setSyncWarning } = useWorkspaceBootstrap({
    boot,
    setBoot,
    setLoading,
    bootOutage,
    setBootOutage,
    bootFailures,
    reachable,
    onBootstrapError: handleBootstrapError,
    setTasks,
    setDailyFinished,
    setSchedules,
    setProjects,
    setOrganization,
    setNotices,
    setNoteRevision,
    setMemoryRevision,
    setSetupSignal: (value) => setupSignalRef.current(value),
    setCalendarDay,
    setCalendarDetail,
    setError,
    setBusy,
    conversationRef: chat.conversationRef,
    setActiveConversation: chat.setActiveConversation,
    setConversationHistoryOff: chat.setConversationHistoryOff,
    setMessages: chat.setMessages,
    setMemories,
    workspaceSwitching,
    onStopVoice: () => voiceStopRef.current(),
    onDisposeVoiceCoordinator: () => coordinatorDisposeRef.current(),
  });
  syncWarningRef.current = setSyncWarning;

  // A 401 while signed in (api.ts, or the change feed in events.ts): the session expired or was ended
  // elsewhere. Go to sign-in with the reason once, instead of a red banner on every action.
  const signedIn = useRef(false);
  signedIn.current = !!boot;
  useEffect(() => {
    const expired = () => {
      if (!signedIn.current || workspaceSwitching.current) return;
      signedIn.current = false;
      void voiceStopRef.current();
      setTasks([]);
      setProjects([]);
      setMemories([]);
      chat.setMessages([]);
      setCalendarDetail(null);
      setBoot(null);
      setError("Your session ended. Sign in again to continue.");
    };
    window.addEventListener(SESSION_EXPIRED, expired);
    return () => window.removeEventListener(SESSION_EXPIRED, expired);
  }, []);

  // A quick list finished from a box, a row or the Tasks page: the toast with Undo and the confirmation for unchecked
  // items live here, so they stay when the box leaves or the page changes.
  const listFinish = useListFinish({ titleOf: (id) => tasks.find((t) => t.id === id)?.title, onChanged: () => load() });

  const today = dayInZone(boot?.preferences.timezone ?? "America/Chicago");
  const { mutate, add, toggle, retryRef } = useWorkspaceMutations({
    setBusy,
    setError,
    setToast,
    setMemoryRevision,
    setSyncWarning,
    load,
    listFinish,
    setQuick,
    quick,
    query,
    taskFilters,
    taskStatus,
    view,
    projects,
    projectFilter,
    organizationFilter,
    today,
    setTasks,
    setDailyFinished,
    openTaskCard,
  });
  retryRefBox.current = retryRef;

  const {
    voiceState,
    setVoiceState,
    voiceLive,
    voiceName,
    setVoiceName,
    wakeEnabled,
    setWakeEnabled,
    wakeStatus,
    wakeRuntime,
    coordinator,
    glowRef,
    voiceGeneration,
    voice,
    startVoice,
  } = useVoiceSession({
    boot,
    selectedTaskId: selected?.id,
    ensureConversation: chat.ensureConversation,
    syncUI: () => siteControlRef.current.syncUI(),
    showActions: (actions) => siteControlRef.current.showActions(actions),
    load,
    setError,
    setCompanion,
    setMessages: chat.setMessages,
  });
  voiceRefBox.current = { voice, voiceState, setVoiceState, voiceGeneration };
  voiceStopRef.current = () => voice.current?.stop();
  coordinatorDisposeRef.current = () => coordinator.current?.dispose();

  const setup = useSetupFlow({
    boot,
    activeConversation: chat.activeConversation,
    conversationRef: chat.conversationRef,
    setActiveConversation: chat.setActiveConversation,
    conversationEpoch: chat.conversationEpoch,
    thinking: chat.thinking,
    chatSubmitLock: chat.chatSubmitLock,
    voiceActive: !!voice.current,
    voiceLive,
    setCompanion,
    setMessages: chat.setMessages,
    setConversationHistoryOff: chat.setConversationHistoryOff,
    setError,
    setToast,
    retryRef,
    guidedRetries: chat.guidedRetries,
    startVoice,
    focusChat: chat.focusChat,
    load,
  });
  inSetupRef.current = setup.inSetup;
  setupSignalRef.current = setup.setSetupSignal;
  openTreeReviewRef.current = setup.openTreeReview;
  setupProposalIdRef.current = setup.setupSession?.tree_proposal_id;

  useEffect(() => {
    if (!boot) return;
    // Warm the on-demand chunks once the first screen has settled.
    const warm = () => Object.values(viewChunks).forEach((chunk) => void chunk().catch(() => {}));
    const idle = window.requestIdleCallback?.(warm, { timeout: 5000 });
    const timer = idle === undefined ? setTimeout(warm, 3000) : undefined;
    return () => {
      if (idle !== undefined) window.cancelIdleCallback?.(idle);
      if (timer) clearTimeout(timer);
    };
  }, [!!boot]);

  useEffect(() => {
    const listen = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        if (mobile) { setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }
        else searchRef.current?.focus();
      }
      if (e.key === "Escape") {
        const activeEditor = editors.current();
        if (activeEditor?.busy || activeEditor?.dirty) return;
        if (activeEditor) { void editors.act({ operation: "close" }).catch((e) => setError(e.message)); return; }
        setSearchOpen(false);
        setSelected(null);
        setReminder(false);
        setScheduleEditor(null);
        setNoteEditor(null);
        setGoogleEvent(null);
        setBulkEditor(null);
        setSidebar(false);
        setCompanion(false);
      }
    };
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, [view, mobile]);
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(""), 4500);
      return () => clearTimeout(timer);
    }
  }, [toast]);
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      if (event.data?.type === "open-inbox") setView("notifications");
      if (event.data?.type === "open-notification" && typeof event.data.url === "string" && event.data.url.startsWith("/?")) location.assign(event.data.url);
    };
    navigator.serviceWorker?.addEventListener("message", handler);
    return () => navigator.serviceWorker?.removeEventListener("message", handler);
  }, []);

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const result = await post<{ csrf: string }>("/auth/login", {
        token: pair.trim(),
      });
      setCsrf(result.csrf);
      setPair("");
      await initialize();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function createTask(date?: string) {
    setSelected({
      id: "new",
      title: "",
      notes: "",
      status: "open",
      priority: 0,
      project: null,
      project_id: projects.find((p) => p.name === projectFilter)?.id ?? null,
      parent_task_id: null,
      assignee: "owner",
      work_type: "",
      tags: [],
      space_id: organizationFilter.space || null,
      area_id: organizationFilter.area || null,
      planned_date: date ?? (planToday && ["today", "week"].includes(view) ? dayInZone(boot?.preferences.timezone ?? "UTC") : null),
      due_date: null,
      due_time: null,
      due_timezone: null,
      revision: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      completed_at: null,
      archived: false,
      occurrence_id: null,
    });
  }
  async function searchAllTasks() {
    try {
      if (editors.current()) await editors.act({ operation: "close" });
      setView("all"); setQuery(taskSearchText.trim()); setTaskStatus("all");
      setProjectFilter(""); setOrganizationFilter(emptyFilter); setTaskFilters(emptyTaskFilters);
      setWorkKind("all"); setWorkLayout("list"); setSearchOpen(false); setSidebar(false);
      setTaskRecordControl({ nonce: crypto.randomUUID(), type_id: "", parent_id: "", field: "", value: "", status: "all", archived: false, layout: "list" });
    } catch (error) { setError((error as Error).message); }
  }
  async function openNote(id: string) {
    try {
      const note = await api<NoteRecord>("/notes/" + encodeURIComponent(id));
      setError("");
      setSelected(null);
      setNoteEditor(note);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function openNoteTask(id: string) {
    try {
      const task = await api<Task>("/tasks/" + encodeURIComponent(id));
      setError("");
      setNoteEditor(null);
      openTaskCard(task);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function openLinkedRecord(record: LinkedRecord) {
    if (record.kind === "record") { await api("/structure/records/" + record.id); setView("organize"); setOrganizationEditor(null); setNoteEditor(null); setCalendarDetail(null); setRecordControl({ nonce: crypto.randomUUID(), record_id: record.id }); return; }
    if (record.kind === "task") { const task = await api<Task>("/tasks/" + record.id); setNoteEditor(null); setSelected(null); openTaskCard(task); }
    else if (record.kind === "note") { const note = await api<NoteRecord>("/notes/" + record.id); setCalendarDetail(null); setNoteEditor(note); }
    else {
      const current = await api<Organization>("/organization");
      const rows = current[record.kind === "project" ? "projects" : record.kind === "goal" ? "goals" : record.kind === "area" ? "areas" : record.kind === "space" ? "spaces" : "actors"];
      if (!rows.some((row) => row.id === record.id)) throw new Error("This record is missing or you no longer have access.");
      setOrganization(current); setView("organize"); setOrganizationTab(record.kind); setNoteEditor(null); setCalendarDetail(null);
      setOrganizationEditor({ kind: record.kind, id: record.id, sequence: Date.now() });
    }
  }
  useEffect(() => {
    const record = initialRecord.current;
    if (!boot || loading || !record || recordOpened.current) return;
    recordOpened.current = true;
    if (record.workspace !== (boot.workspace?.id ?? "personal")) { setLinkWorkspace(record.workspace); return; }
    void openLinkedRecord(record).catch(() => setError("This record is missing or you no longer have access. Check the selected workspace or ask its owner."));
  }, [!!boot, loading]);
  useEffect(() => {
    const requested = pendingSelection.current;
    pendingSelection.current = null;
    setSelectedTaskIds(requested ?? []);
    setSelectingTasks(requested !== null);
  }, [
    view,
    query,
    taskStatus,
    projectFilter,
    workKind,
    calendarDay,
    selectionRequest,
  ]);
  useEffect(() => {
    if (!highlight || !["reminders", "calendar"].includes(view)) return;
    let attempts = 0;
    const timer = setInterval(() => {
      const target = document.getElementById("record-" + highlight);
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.focus({ preventScroll: true });
        clearInterval(timer);
      } else if (++attempts >= 30) clearInterval(timer);
    }, 100);
    const clear = setTimeout(() => setHighlight(null), 12000);
    return () => {
      clearInterval(timer);
      clearTimeout(clear);
    };
  }, [highlight, view]);

  async function openWorkRecord(action: ActionChange) {
    if (!action.entity_id) return;
    if (action.kind === "record") { setView("organize"); setOrganizationEditor(null); setRecordControl({ nonce: crypto.randomUUID(), record_id: action.entity_id }); return; }
    const form = action.kind === "schedule" ? "reminder" : action.kind === "planning" ? "event" : action.kind;
    await siteControl.applyAction({ id: crypto.randomUUID(), kind: "form", form, entity_id: action.entity_id } as UIAction);
    setActivityOpen(false);
    if (mobile) setCompanion(false);
  }

  const pushKey = boot?.capabilities.push ? boot.vapid_public_key : null;
  useEffect(() => {
    if (!pushKey) return;
    void ensurePushSubscription(pushKey);
    return watchPushSubscription(pushKey);
  }, [pushKey, boot?.account_id, boot?.workspace?.id]);
  async function enablePush() {
    if (!("PushManager" in window)) {
      setError("This browser does not support notifications. Notifications still work.");
      return;
    }
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setToast("Notifications are off. Reminders stay in Notifications.");
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const raw = atob(boot!.vapid_public_key.replace(/-/g, "+").replace(/_/g, "/"));
      const key = Uint8Array.from(raw, (c) => c.charCodeAt(0));
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        }));
      await post("/push", subscription.toJSON());
      setToast("Notifications enabled on this device");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const historyOff = chat.conversationHistoryOff || !boot?.preferences.history_enabled;
  const [boxes, setBoxes] = useState<TodayBoxData[] | null>(null);
  const [boxesError, setBoxesError] = useState("");
  const [boxesRead, setBoxesRead] = useState(0);
  useEffect(() => {
    if (!dashboard || !boot) return;
    let live = true;
    api<{ boxes: TodayBoxData[] }>("/today/boxes?day=" + today)
      .then((data) => { if (live) { setBoxes(data.boxes); setBoxesError(""); } })
      .catch((e) => { if (live) setBoxesError((e as Error).message); });
    return () => { live = false; };
  }, [dashboard, !!boot, today, tasks, boxesRead]);
  const readBoxes = () => setBoxesRead((n) => n + 1);
  const endOfWeek = new Date(today + "T12:00:00");
  endOfWeek.setDate(endOfWeek.getDate() + 6);
  const weekEnd = endOfWeek.toISOString().slice(0, 10);
  const open = tasks.filter((t) => !["completed", "cancelled"].includes(t.status));
  const openCount = open.filter((t) => !t.archived).length;
  const todayCount = open.filter((t) => !t.archived && scheduledBy(t, today)).length;
  const filtered = tasks
    .filter((t) => {
      if (
        query &&
        !t.title.toLowerCase().includes(query.toLowerCase()) &&
        !t.project?.toLowerCase().includes(query.toLowerCase())
      )
        return false;
      if (
        taskStatus === "active"
          ? ["completed", "cancelled"].includes(t.status)
          : taskStatus !== "all" && t.status !== taskStatus
      )
        return false;
      if (!matchesTaskFilters(t, taskFilters)) return false;
      if (projectFilter && t.project !== projectFilter) return false;
      if (!matchesOrganization(t, organizationFilter, organization)) return false;
      if (view === "today") return scheduledBy(t, today);
      if (view === "week") return scheduledBy(t, weekEnd);
      if (view === "inbox") return !t.project_id && !t.area_id && !t.space_id;
      return true;
    })
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") ||
        (a.due_time ?? "99:99").localeCompare(b.due_time ?? "99:99") ||
        b.created_at.localeCompare(a.created_at),
    );
  const unread = notices.filter((n) => !n.read_at).length;

  const siteControl = useAppSiteControl({
    boot,
    view,
    setView,
    editors,
    organization,
    organizationTab,
    setOrganizationTab,
    organizationLayout,
    setOrganizationLayout,
    organizationVisible,
    organizationEditing,
    setOrganization,
    organizationEditor,
    setOrganizationEditor,
    projects,
    setProjects,
    tasks,
    schedules,
    setSchedules,
    memories,
    setMemories,
    filtered,
    noteVisible,
    workVisible,
    workLayout,
    setWorkLayout,
    workSort,
    setWorkSort,
    workGroup,
    setWorkGroup,
    timelineDate,
    setTimelineDate,
    timelineSpan,
    setTimelineSpan,
    today,
    settingsSection,
    setSettingsSection,
    setConnectionTab,
    noteListId,
    setNoteListId,
    notesMode,
    setNotesMode,
    showArchived,
    setShowArchived,
    taskFilters,
    setTaskFilters,
    taskStatus,
    setTaskStatus,
    projectFilter,
    setProjectFilter,
    organizationFilter,
    setOrganizationFilter,
    workKind,
    setWorkKind,
    query,
    setQuery,
    collectionContext,
    setRecordControl,
    setTodayList,
    applySavedView,
    savedViewState,
    setSavedViewRevision,
    selectedTaskIds,
    pendingSelection,
    setSelectionRequest,
    calendarDay,
    setCalendarDay,
    calendarMode,
    setCalendarMode,
    setHighlight,
    openCalendarEntry,
    openTaskCard,
    createTask,
    openRemoteaRun,
    openRunId: remotea.panel.run,
    setMeetingSource,
    activityOpen,
    setActivityOpen,
    companion,
    setCompanion,
    mobile,
    setSidebar,
    selected,
    reminder,
    scheduleEditor,
    setScheduleEditor,
    editingMemory,
    setEditingMemory,
    noteEditor,
    setNoteEditor,
    googleEvent,
    setGoogleEvent,
    bulkEditor,
    setBulkEditor,
    calendarDetail,
    setCalendarDetail,
    voiceName,
    setVoiceName,
    voiceState,
    wakeEnabled,
    coordinator,
    density,
    setDensity,
    thinking: chat.thinking,
    activeWork: chat.activeWork,
    setError,
  });
  siteControlRef.current = siteControl;

  const titles: Record<View, string> = {
    organize: "Organization",
    today: "Tasks",
    inbox: "Tasks",
    week: "Tasks",
    all: "Tasks",
    reminders: "Task alerts",
    calendar: "Calendar",
    notes: "Notes",
    memory: "Memory",
    questions: "Questions",
    notifications: "Notifications",
    settings: "Settings",
    remotea: "remotea",
    meetings: "Meetings",
    person: "Person",
    needs: "Needs you",
  };
  const previousLayer = useRef({ record: null as string | null, structure: false });
  useEffect(() => {
    const previous = previousLayer.current;
    const record = editors.summary?.kind === "record" ? editors.summary.record_id : null;
    const structure = !!collectionContext.design;
    if ((previous.record && !record) || (previous.structure && !structure)) {
      const consume = (control: typeof recordControl) => control ? {
        ...control,
        ...(control.record_id === previous.record && !record ? { record_id: undefined } : {}),
        ...(previous.structure && !structure ? { design: false, proposal_id: undefined } : {}),
      } : control;
      setRecordControl(consume); setTaskRecordControl(consume);
    }
    previousLayer.current = { record, structure };
  }, [editors.summary?.kind, editors.summary?.record_id, collectionContext.design]);
  const detailKey = (detail: typeof editors.summary) => detail ? `${detail.kind}:${detail.record_id ?? "new"}:${detail.mode}` : "";
  const navigation = {
    view, settingsSection, connectionTab, query, savedViewState, collectionContext, calendarMode, calendarDay,
    noteListId, notesMode, showArchived, todayList, companion, activityOpen, sidebar, searchOpen, detail: editors.summary, runPanel: remotea.panel.run, meetingSource, personActor,
    selected, reminder, scheduleEditor, noteEditor, googleEvent, calendarDetail, bulkEditor, editingMemory, organizationEditor,
  };
  const navigationUrl = isTaskTab(view) && !dashboard ? viewLink(savedViewState) : new URL(location.href);
  if (!isTaskTab(view) || dashboard) { navigationUrl.searchParams.set("view", view); navigationUrl.searchParams.delete("tab"); navigationUrl.searchParams.delete("state"); }
  if (view === "settings") navigationUrl.searchParams.set("section", settingsSection); else navigationUrl.searchParams.delete("section");
  if (view === "settings" && settingsSection === "integrations") navigationUrl.searchParams.set("connection", connectionTab); else navigationUrl.searchParams.delete("connection");
  if (editors.summary?.record_id && ["record", "task", "note", "project", "goal", "area", "space", "actor"].includes(editors.summary.kind)) {
    navigationUrl.searchParams.set("record", editors.summary.kind + ":" + editors.summary.record_id);
    navigationUrl.searchParams.set("workspace", boot?.workspace?.id ?? "personal");
  } else if (!linkWorkspace) { navigationUrl.searchParams.delete("record"); navigationUrl.searchParams.delete("workspace"); }
  if (view === "notes" && noteListId) navigationUrl.searchParams.set("note_list", noteListId); else navigationUrl.searchParams.delete("note_list");
  if (view === "organize") {
    if (collectionContext.parent_id) navigationUrl.searchParams.set("home", String(collectionContext.parent_id)); else navigationUrl.searchParams.delete("home");
    navigationUrl.searchParams.set("layout", String(collectionContext.layout ?? "browse"));
    navigationUrl.searchParams.set("contents", String(collectionContext.section ?? "groups"));
  } else { navigationUrl.searchParams.delete("home"); navigationUrl.searchParams.delete("layout"); navigationUrl.searchParams.delete("contents"); }
  if (activityOpen) navigationUrl.searchParams.set("activity", "1"); else navigationUrl.searchParams.delete("activity");
  if (remotea.panel.run) navigationUrl.searchParams.set("run", remotea.panel.run); else navigationUrl.searchParams.delete("run");
  if (view === "meetings" && meetingSource) navigationUrl.searchParams.set("source", meetingSource); else navigationUrl.searchParams.delete("source");
  if (view === "person" && personActor) navigationUrl.searchParams.set("actor", personActor); else navigationUrl.searchParams.delete("actor");
  if (pairCode) navigationUrl.searchParams.set("pair", pairCode); else navigationUrl.searchParams.delete("pair");
  const openRecord = editors.summary?.record_id ? editors.summary.kind + ":" + editors.summary.record_id : null;
  useEffect(() => {
    if (boot) recordNavigation(view, remotea.panel.run, navigationUrl.pathname + navigationUrl.search);
  }, [!!boot, view, remotea.panel.run, openRecord, meetingSource, personActor]);
  useAppHistory({
    enabled: !!boot && !loading,
    snapshot: navigation,
    page: view + (view === "settings" ? ":" + settingsSection + (settingsSection === "integrations" ? ":" + connectionTab : "") : view === "notes" ? ":" + noteListId : view === "organize" ? ":" + String(collectionContext.parent_id ?? "") + ":" + String(collectionContext.layout ?? "browse") + ":" + String(collectionContext.section ?? "groups") : view === "meetings" ? ":" + (meetingSource ?? "") : view === "person" ? ":" + (personActor ?? "") : ""),
    layers: [sidebar ? "navigation" : "", searchOpen ? "search" : "", companion ? "chat" : "", activityOpen ? "activity" : "", remotea.panel.run ? "run:" + remotea.panel.run : "", collectionContext.design ? "structure" : "", detailKey(editors.summary)].filter(Boolean),
    url: navigationUrl.href,
    onError: setError,
    restore: async (target) => {
      if (collectionContext.design && collectionContext.design_dirty && (!target.collectionContext.design || view !== target.view)) {
        throw new Error("Apply your structure changes or close the structure editor before leaving.");
      }
      const detailChanged = detailKey(editors.summary) !== detailKey(target.detail);
      if (detailChanged && editors.current()) await editors.act({ operation: "close" });
      if (isTaskTab(target.view)) applySavedView(target.savedViewState); else setView(target.view);
      setTodayList(target.todayList);
      setQuery(target.query); setSettingsSection(target.settingsSection); setConnectionTab(target.connectionTab ?? "agents"); setCalendarMode(target.calendarMode);
      setCalendarDay(target.calendarDay); setNotesMode(target.notesMode); setNoteListId(target.noteListId); setShowArchived(target.showArchived);
      setCompanion(target.companion); setActivityOpen(target.activityOpen); setSidebar(target.sidebar); setSearchOpen(target.searchOpen);
      setMeetingSource(target.meetingSource); setPersonActor(target.personActor);
      if (target.runPanel !== remotea.panel.run) { if (target.runPanel) remoteaActions.openRun(target.runPanel); else remoteaActions.closePanel(); }
      const collection = target.collectionContext;
      (isTaskTab(target.view) ? setTaskRecordControl : setRecordControl)({
        nonce: crypto.randomUUID(),
        type_id: String(collection.type_id ?? ""),
        parent_id: String(collection.parent_id ?? ""),
        section: String(collection.section ?? "groups"),
        layout: String(collection.layout ?? "browse"),
        group: String(collection.group ?? "status"),
        field: String(collection.field ?? ""),
        value: String(collection.value ?? ""),
        status: String(collection.status ?? "active"),
        archived: !!collection.archived,
        design: !!collection.design,
        ...(detailChanged && target.detail?.kind === "record" && target.detail.record_id ? { record_id: target.detail.record_id } : {}),
      });
      if (detailChanged) {
        setSelected(target.selected); setReminder(target.reminder); setScheduleEditor(target.scheduleEditor);
        setNoteEditor(target.noteEditor); setGoogleEvent(target.googleEvent); setCalendarDetail(target.calendarDetail);
        setBulkEditor(target.bulkEditor); setEditingMemory(target.editingMemory); setOrganizationEditor(target.organizationEditor);
        const record = target.detail;
        if (record?.record_id && ["task", "note", "project", "goal", "area", "space", "actor"].includes(record.kind)) {
          await openLinkedRecord({ kind: record.kind as LinkedRecord["kind"], id: record.record_id });
          setView(target.view);
        }
        if (record) {
          const deadline = performance.now() + 5000;
          while ((editors.current()?.kind !== record.kind || (editors.current()?.record_id ?? null) !== record.record_id) && performance.now() < deadline) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          }
        }
      }
    },
  });

  if (loading) {
    return (
      <div className="splash">
        <BrandMark size={44} />
        <p>Opening Eridani…</p>
      </div>
    );
  }
  if (!boot && bootOutage) return <OutageScreen/>;
  if (!boot) {
    return (
      <LoginScreen
        googleLogin={googleLogin}
        pairingLogin={pairingLogin}
        pair={pair}
        onPair={setPair}
        busy={busy}
        setBusy={setBusy}
        error={error}
        setError={setError}
        onSignIn={signIn}
      />
    );
  }
  if (pairCode) {
    return (
      <DevicePairView
        code={pairCode}
        onDone={() => setPairCode(null)}
        onOpenSettings={() => {
          setPairCode(null);
          setView("settings");
          setSettingsSection("integrations");
          setConnectionTab("remotea");
        }}
      />
    );
  }

  const workFilterCount = [
    taskStatus !== "active",
    !!projectFilter,
    ...Object.values(organizationFilter).map(Boolean),
    ...Object.values(taskFilters).map(Boolean),
    workKind !== "all",
  ].filter(Boolean).length;
  const workFilterFields = (
    <WorkFilterFields
      view={view}
      organization={organization}
      organizationFilter={organizationFilter}
      setOrganizationFilter={setOrganizationFilter}
      taskStatus={taskStatus}
      setTaskStatus={setTaskStatus}
      projectFilter={projectFilter}
      setProjectFilter={setProjectFilter}
      projects={projects}
      taskFilters={taskFilters}
      setTaskFilters={setTaskFilters}
      workSort={workSort}
      setWorkSort={setWorkSort}
      workGroup={workGroup}
      setWorkGroup={setWorkGroup}
      workKind={workKind}
      setWorkKind={setWorkKind}
      setQuery={setQuery}
    />
  );

  return (
    <RecordNavigator workspace={boot.workspace?.id ?? "personal"} view={view} onOpen={openLinkedRecord}><TaskCardHostContext.Provider value={{
      tasks, schedules,
      account: { name: boot.name, accountId: boot.account_id, workspaceId: boot.workspace?.id ?? null },
      actors: organization.actors,
      timezone: boot.preferences.timezone,
      openNote: (id) => void openNote(id),
      newNote: (task) => { setNoteEditor(blankNote(task)); setError(""); },
      reminder: (schedule, task) => setScheduleEditor({ schedule, task }),
      reserveTime,
    }}><div
      className={
        "app-shell density-" +
        density +
        " " +
        (voiceState && !voiceState.closed ? "voice-active" : "")
      }
    >
      {sidebar && (
        <button
          className="nav-scrim"
          aria-label="Close navigation"
          onClick={() => setSidebar(false)}
        />
      )}
      <AppSidebar
        boot={boot}
        view={view}
        setView={setView}
        dashboard={dashboard}
        setTodayList={setTodayList}
        lastTaskTab={lastTaskTab}
        todayCount={todayCount}
        openCount={openCount}
        needsCount={needsCount}
        meetingsOn={meetingsOn}
        sidebar={sidebar}
        setSidebar={setSidebar}
        setQuery={setQuery}
        setMeetingSource={setMeetingSource}
        setSettingsSection={setSettingsSection}
        editors={editors}
        coordinator={coordinator}
        voice={voice}
        workspaceSwitching={workspaceSwitching}
        onLogout={async () => {
          chat.conversationEpoch.current += 1;
          chat.guidedRetries.current.clear(); retryRef.current = null;
          chat.chatSubmitLock.current = false; chat.setThinking(false);
          await coordinator.current?.dispose();
          await voice.current?.stop();
          await post("/auth/logout");
          setBoot(null);
          setTasks([]);
          chat.setMessages([]);
          chat.conversationRef.current = null; chat.setActiveConversation(null);
          sessionStorage.removeItem("jarvis-conversation");
        }}
      />
      <div className="main-shell">
        <header className="topbar">
          <h1 className="topbar-title">{dashboard ? "Today" : titles[view]}</h1>
          {mobile && <button className="icon-button mobile-search" aria-label="Search tasks" onClick={() => { setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }}><Search size={20} /></button>}
          <form role="search" aria-label="Task search" className={"search " + (searchOpen ? "search-expanded" : "")} onSubmit={(e) => { e.preventDefault(); void searchAllTasks(); }}>
            <Search size={17} aria-hidden="true" />
            <input
              ref={searchRef}
              value={taskSearchText}
              onChange={(e) => setTaskSearchText(e.target.value)}
              placeholder="Search tasks, notes, people…"
              aria-label="Search tasks"
            />
            <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
            <button type="submit" className="icon-button search-submit" aria-label="Find tasks"><ArrowUp size={16} /></button>
            {mobile && <button type="button" className="icon-button" aria-label="Close search" onClick={() => setSearchOpen(false)}><X size={18} /></button>}
          </form>
          <div className="top-actions">
            <button
              className={"btn btn-ghost activity-toggle " + (chat.attentionWork ? "needs-attention" : "")}
              aria-label={"Dani activity, " + chat.activeWork + " pending, " + chat.attentionWork + " need attention"}
              title="Dani activity"
              onClick={() => { setActivityFocus(undefined); setActivityOpen(true); }}
            >
              <Clock3 size={18} /><span>Activity</span>{(chat.activeWork + chat.attentionWork > 0) && <b>{chat.activeWork + chat.attentionWork}</b>}
            </button>
            {remotea.enabled && (() => {
              const badge = runsBadge(remotea.activeRuns, remotea.pending, remotea.status?.hosts ?? []);
              return (
                <button
                  className={"btn btn-ghost activity-toggle " + (badge.attention ? "needs-attention" : "")}
                  aria-label={badge.aria}
                  title="Agent runs: active runs and the ones waiting for you"
                  onClick={() => setRunsOpen(true)}
                >
                  <SquareTerminal size={18} /><span>Runs</span>{badge.count > 0 && <b>{badge.count}</b>}
                </button>
              );
            })()}
            <NotificationBell unread={unread} current={view === "notifications"} onOpen={() => setView("notifications")} />
          </div>
        </header>
        <OutageBanner/>
        {linkWorkspace && (
          <div className="error-banner" role="status">
            <span>This record link belongs to another workspace. Switch to open it; the link does not grant access.</span>
            <button onClick={async () => { try { await post("/accounts/switch", { workspace_id: linkWorkspace === "personal" ? null : linkWorkspace }); location.reload(); } catch { setError("That workspace is unavailable to your account. Ask its owner for access."); } }}>Open linked workspace</button>
            <button onClick={() => setLinkWorkspace(null)}>Dismiss</button>
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            {retryRef.current && !noteEditor && !bulkEditor && (
              <button onClick={() => void retryRef.current?.()}>
                Retry same request
              </button>
            )}
            <button
              className="icon-button"
              aria-label="Dismiss error"
              onClick={() => setError("")}
            >
              <X size={16} />
            </button>
          </div>
        )}
        <div className={"workspace " + (mobile && companion ? "chat-sheet-open" : "")}>
          <main className={"content" + (view === "settings" ? " settings-page" : "")} inert={(mobile && companion) || panelSheet}>
            {/* One crashing view leaves the shell, chat and other views working; switching views clears it. */}
            <ErrorBoundary name={view} resetKey={view}>
            {!dashboard && view !== "calendar" && <div className="page-heading"><h1>{titles[view]}</h1></div>}
            {view === "calendar" && (
              <div className="page-heading cal-page-head">
                <h1>{titles[view]}</h1>
                <div className="cal-toolbar">
                  <label className="toolbar-search"><Search size={16} aria-hidden="true" /><input type="search" aria-label={searchLabel} placeholder={searchLabel + "…"} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
                  <Popover
                    label={"Filters" + (workFilterCount ? ", " + workFilterCount + " active" : "")}
                    panelClassName="filter-popover cal-filter-popover"
                    button={<><ListFilter size={16} aria-hidden="true" /><span className="toolbar-label">Filters</span>{workFilterCount > 0 && <span className="toolbar-count">{workFilterCount}</span>}</>}
                  >
                    {() => <div className="filter-fields task-filters">{workFilterFields}</div>}
                  </Popover>
                  <Popover
                    label="Actions"
                    className="cal-actions"
                    panelClassName="menu-popover"
                    button={<><Plus size={16} aria-hidden="true" /><span className="toolbar-label">Actions</span></>}
                  >
                    {(close) => (
                      <div className="menu-list">
                        <button type="button" className="menu-item" onClick={() => { close(); setGoogleEvent({ id: "new", entity_id: "new", kind: "event", title: "New event", date: calendarDay || today, at: null, status: "active", project_id: null, task_id: null, revision: 1, projected: false, notification_id: null }); }}><CalendarPlus size={16} aria-hidden="true" />New event</button>
                        <button type="button" className="menu-item" onClick={() => { close(); createTask(calendarDay || today); }}><Plus size={16} aria-hidden="true" />New task</button>
                        <button type="button" className="menu-item" onClick={() => { close(); setScheduleEditor({ schedule: null, date: calendarDay || today }); }}><Clock3 size={16} aria-hidden="true" />Task reminder</button>
                      </div>
                    )}
                  </Popover>
                </div>
              </div>
            )}
            {!isTaskTab(view) && view !== "settings" && view !== "questions" && view !== "needs" && view !== "remotea" && view !== "meetings" && view !== "person" && view !== "notes" && view !== "organize" && view !== "calendar" && (
              <label className="page-search"><Search size={16} /><input aria-label={searchLabel} placeholder={searchLabel + "…"} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
            )}
            {!boot.workspace?.id && dashboard && <Onboarding compact established={setupEstablished(organization)} onChanged={() => void load()} onTalk={setup.startSetup} setup={setup.setupSession} voiceAvailable={!!boot.capabilities.voice} />}
            {isTaskTab(view) && !dashboard && boot.workspace?.role !== "viewer" && <div className="quick-capture-launch"><QuickCapture onCreated={(task) => { void load(); openTaskCard(task); }} /></div>}
            {dashboard && boot && (
              <Today
                tasks={tasks}
                finishedTasks={mergeFinishedTasks(dailyFinished, tasks)}
                schedules={schedules}
                today={today}
                zone={boot.preferences.timezone}
                busy={busy}
                canEdit={boot.workspace?.role !== "viewer"}
                noteRevision={noteRevision}
                quick={quick}
                onQuick={setQuick}
                onAdd={add}
                onTask={openTaskCard}
                onToggle={(task) => void toggle(task)}
                onEntry={openCalendarEntry}
                onNote={(id) => void openNote(id)}
                boxes={boxes}
                boxesError={boxesError}
                onOpenList={openTaskCard}
                onBoxesChanged={readBoxes}
                onListFinished={(finished) => { listFinish.finished(finished); readBoxes(); }}
                onOpenProject={(id) => { setView("organize"); setOrganizationEditor(null); setRecordControl({ nonce: crypto.randomUUID(), parent_id: id, layout: "browse", section: "work" }); }}
                onNavigate={(target) => { setQuery(""); if (target === "tasks-today") { setTodayList(true); } else setView(target); }}
              />
            )}
            {view === "reminders" && (
              <div className="view-control-row">
                <details className="filter-panel">
                  <summary>Filters{workFilterCount > 0 && <span>{workFilterCount}</span>}</summary>
                  <div className="task-filters">{workFilterFields}</div>
                </details>
              </div>
            )}
            {["calendar", "reminders"].includes(view) && (
              <div className="active-filters" aria-label="Active filters">
                {[
                  { label: query ? "Search: " + query : "", clear: () => setQuery("") },
                  { label: projectFilter, clear: () => setProjectFilter("") },
                  ...(["space", "area", "goal"] as const).map((key) => ({ label: organization[key === "space" ? "spaces" : key === "area" ? "areas" : "goals"].find((r) => r.id === organizationFilter[key])?.name ?? "", clear: () => setOrganizationFilter({ ...organizationFilter, [key]: "", ...(key === "space" ? { area: "" } : {}) }) })),
                  { label: taskStatus !== "active" ? "Status: " + humanLabel(taskStatus) : "", clear: () => setTaskStatus("active") },
                  ...Object.entries(taskFilters).map(([key, value]) => ({ label: value ? humanLabel(key) + ": " + (key === "assignee" ? organization.actors.find((a) => a.id === value)?.name ?? value : value) : "", clear: () => setTaskFilters({ ...taskFilters, [key]: "" }) })),
                  { label: workKind !== "all" ? humanLabel(workKind) : "", clear: () => setWorkKind("all") },
                ].filter((chip) => chip.label).map((chip, index) => <button key={index} className="filter-chip" aria-label={"Remove filter: " + chip.label} onClick={chip.clear}>{chip.label}<X size={13} /></button>)}
              </div>
            )}
            {["calendar", "reminders"].includes(view) && (
              <Workspace
                taskFilters={taskFilters}
                onGoogleEvent={openCalendarEntry}
                organization={organization}
                organizationFilter={organizationFilter}
                calendar={view === "calendar"}
                calendarMode={calendarMode}
                onCalendarMode={setCalendarMode}
                day={calendarDay || today}
                onDay={setCalendarDay}
                today={today}
                tasks={tasks}
                schedules={schedules}
                notices={notices}
                projects={projects}
                zone={boot.preferences.timezone}
                query={query}
                status={taskStatus}
                project={projectFilter}
                kind={view === "reminders" ? "reminder" : workKind}
                highlight={highlight}
                busy={busy}
                onSchedule={(schedule) => setScheduleEditor({ schedule })}
                createTask={createTask}
                createReminder={(date) => setScheduleEditor({ schedule: null, date })}
                mutate={mutate}
                onVisible={setWorkVisible}
              />
            )}
            {isTaskTab(view) && !dashboard && (
              <StructureWorkspace
                listFinish={listFinish}
                todayFinished={<FinishedToday tasks={mergeFinishedTasks(dailyFinished, tasks)} today={today} zone={boot.preferences.timezone} busy={busy} canEdit={boot.workspace?.role !== "viewer"} onTask={openTaskCard} onReopen={(task) => void toggle(task)} />}
                tabs={<TaskTabs value={view} onChange={(tab) => { setTodayList(tab === "today"); setView(tab); }} />}
                viewLink={() => viewLink(savedViewState).href}
                onApplyTaskView={(state) => { const parsed = viewStateSchema.safeParse(state); if (parsed.success) { applySavedView(parsed.data); setTodayList(parsed.data.tab === "today"); } }}
                sortFilter={workSort}
                control={taskRecordControl}
                selecting={selectingTasks}
                selectedIds={selectedTaskIds}
                onSelecting={(value) => { setSelectingTasks(value); if (!value) setSelectedTaskIds([]); }}
                onSelection={setSelectedTaskIds}
                onBulk={() => { setError(""); setBulkEditor(tasks.filter((t) => selectedTaskIds.includes(t.id))); }}
                key={boot.workspace?.id ?? "personal"}
                onContext={setCollectionContext}
                statusFilter={taskStatus}
                homeFilter={organizationFilter.area || organizationFilter.space || projects.find((p) => p.name === projectFilter)?.id || ""}
                layoutFilter={workLayout}
                groupFilter={workGroup}
                onQuery={setQuery}
                onTab={(tab) => { setTodayList(tab === "today"); setView(tab); }}
                capability="work"
                tab={view}
                today={today}
                query={query}
                canEdit={boot.workspace?.role !== "viewer"}
                canDesign={!boot.workspace?.id || boot.workspace?.role === "owner"}
                refresh={noteRevision}
                onChanged={() => void load()}
                onVisible={setWorkVisible}
                onTask={(id) => { const task = tasks.find((t) => t.id === id); if (task) openTaskCard(task); else void openNoteTask(id); }}
              />
            )}
            {view === "notifications" && (
              <NotificationsView
                pendingNotices={pendingNotices}
                query={query}
                timezone={boot.preferences.timezone}
                tasks={tasks}
                onEnablePush={enablePush}
                onOpenRun={openRemoteaRun}
                onOpenMeeting={openMeeting}
                onOpenActivity={() => setActivityOpen(true)}
                onView={setView}
                onOpenTaskCard={openTaskCard}
                onOpenNoteTask={openNoteTask}
                mutate={mutate}
              />
            )}
            {view === "organize" && organizationEditor && (
              <ProductivityPage
                tasks={tasks}
                organization={organization}
                busy={busy}
                mutate={mutate}
                query={query}
                highlight={highlight}
                onEditing={setOrganizationEditing}
                tab={organizationTab}
                onTab={setOrganizationTab}
                layout={organizationLayout}
                onLayout={setOrganizationLayout}
                archived={showArchived}
                onArchived={setShowArchived}
                space={organizationFilter.space}
                onSpace={(space) => setOrganizationFilter({ ...emptyFilter, space })}
                editorRequest={organizationEditor}
                onEditorRequestHandled={() => setOrganizationEditor(null)}
                onVisible={setOrganizationVisible}
                today={today}
                timelineDate={timelineDate || today}
                timelineSpan={timelineSpan}
                onTimelineDate={setTimelineDate}
                onTimelineSpan={setTimelineSpan}
                onProject={(p) => { setProjectFilter(p.name); setOrganizationFilter(emptyFilter); setQuery(""); setView("all"); }}
                onNote={(id) => { void openNote(id); }}
              />
            )}
            {view === "organize" && !organizationEditor && (
              <StructureWorkspace
                listFinish={listFinish}
                today={today}
                searchLabel="Search organization"
                onVisible={setOrganizationVisible}
                onContext={setCollectionContext}
                onQuery={setQuery}
                control={recordControl}
                query={query}
                canEdit={boot.workspace?.role !== "viewer"}
                canDesign={!boot.workspace?.id || boot.workspace?.role === "owner"}
                onTalkStructure={boot.workspace?.id ? undefined : (name) => chat.startGuidedConversation(typesFieldsRequest(name))}
                refresh={noteRevision}
                onChanged={() => void load()}
              />
            )}
            {view === "notes" && (
              <NotesPage
                listId={noteListId}
                onList={setNoteListId}
                canEdit={boot.workspace?.role !== "viewer"}
                onQuery={setQuery}
                archived={showArchived}
                onArchived={setShowArchived}
                mode={notesMode}
                onMode={setNotesMode}
                organization={organization}
                organizationFilter={organizationFilter}
                onOrganizationFilter={setOrganizationFilter}
                query={query}
                projects={projects}
                project={projectFilter}
                onProject={setProjectFilter}
                revision={noteRevision}
                onVisible={setNoteVisible}
                onOpen={(id) => void openNote(id)}
                onNew={() => { setError(""); setNoteEditor(blankNote()); }}
              />
            )}
            {view === "remotea" && (boot.preferences.remotea_enabled ? <Suspense fallback={<p role="status">Loading remotea…</p>}><Remotea /></Suspense>
              : <p>remotea is off. Turn it on in Settings → Connections.</p>)}
            {view === "meetings" && <Suspense fallback={<p role="status">Loading meetings…</p>}><Meetings sourceId={meetingSource} zone={boot.preferences.timezone} onOpen={setMeetingSource} onPerson={openPerson} /></Suspense>}
            {view === "person" && <Suspense fallback={<p role="status">Loading…</p>}><PersonPage actorId={personActor} onMeetings={() => { setMeetingSource(null); setView("meetings"); }} onMeeting={openMeeting} onPerson={openPerson} /></Suspense>}
            {view === "needs" && (boot.workspace?.id ? <p>Switch to Personal to see what needs you.</p>
              : <Suspense fallback={<p role="status">Loading…</p>}><NeedsYouPage refresh={memoryRevision + noteRevision} onOpen={openNeeded} people={organization.actors} /></Suspense>)}
            {view === "questions" && (boot.workspace?.id ? <p>Switch to Personal to review your questions.</p> : <Questions refresh={memoryRevision + noteRevision} people={organization.actors} />)}
            {view === "organize" && !boot.workspace?.id && <Questions organization compact refresh={noteRevision} />}
            {view === "memory" && (
              <MemoryView
                boot={boot}
                query={query}
                busy={busy}
                memories={memories}
                setMemories={setMemories}
                memoryRevision={memoryRevision}
                setMemoryRevision={setMemoryRevision}
                mutate={mutate}
                setToast={setToast}
                setError={setError}
                onEditMemory={setEditingMemory}
                onSetupAboutYou={setup.setSetupModeFor}
                onOpenConversation={chat.openNoteConversation}
              />
            )}
            {view === "settings" && (
              <AppSettingsView
                boot={boot}
                setBoot={setBoot}
                personal={personal}
                meetingsOn={meetingsOn}
                busy={busy}
                noteRevision={noteRevision}
                settingsSection={settingsSection}
                setSettingsSection={setSettingsSection}
                connectionTab={connectionTab}
                setConnectionTab={setConnectionTab}
                density={density}
                setDensity={setDensity}
                voiceState={voiceState}
                voiceName={voiceName}
                setVoiceName={setVoiceName}
                wakeEnabled={wakeEnabled}
                setWakeEnabled={setWakeEnabled}
                wakeStatus={wakeStatus}
                wakeRuntime={wakeRuntime}
                coordinator={coordinator}
                setupSession={setup.setupSession}
                onStartSetup={setup.startSetup}
                onLoad={load}
                onOpenNoteTask={openNoteTask}
                onEnablePush={enablePush}
                mutate={mutate}
              />
            )}
            </ErrorBoundary>
            <footer className="page-footer">
              <Shield size={13} />
              <FooterStatus
                text={syncWarning || (!boot.capabilities.worker ? "Background work is paused" : chat.activeWork ? `${chat.activeWork} request${chat.activeWork === 1 ? "" : "s"} in progress` : chat.attentionWork ? "Dani has work that needs attention" : "Connected. Changes save automatically.")}
                onAttention={!syncWarning && boot.capabilities.worker && !chat.activeWork && chat.attentionWork ? () => { setActivityFocus("attention"); setActivityOpen(true); } : undefined}
              />
            </footer>
          </main>
          <CompanionPanel
            boot={boot}
            mobile={mobile}
            companion={companion}
            setCompanion={setCompanion}
            thinking={chat.thinking}
            voiceState={voiceState}
            voiceLive={voiceLive}
            voice={voice}
            wakeRuntime={wakeRuntime}
            historyOff={historyOff}
            inSetup={setup.inSetup}
            setupSession={setup.setupSession}
            activeConversation={chat.activeConversation}
            chatText={chat.chatText}
            setChatText={chat.setChatText}
            chatInput={chat.chatInput}
            chatPinned={chat.chatPinned}
            messageEnd={chat.messageEnd}
            chatEntries={chat.chatEntries}
            hasMessages={!!chat.messages.length}
            hasAssistantMessage={chat.messages.some((m) => m.role === "assistant")}
            pendingReplies={chat.pendingReplies}
            replyStreams={chat.replyStreams}
            activeWork={chat.activeWork}
            workItems={chat.work.items}
            onRefreshWork={chat.work.refresh}
            onOpenWorkRecord={openWorkRecord}
            onNewChat={chat.newChat}
            onSendChat={chat.sendChat}
            onStartVoice={startVoice}
            onSwitchSetupToVoice={setup.switchSetupToVoice}
            onProposeSetup={setup.proposeSetup}
            onOpenTreeReview={setup.openTreeReview}
            onOpenMemoryReview={() => setup.setMemoryReview(true)}
            onRequestFinishSetup={setup.requestFinishSetup}
            onVoiceSettings={() => { setView("settings"); setSettingsSection("voice"); setCompanion(false); }}
            onMorePending={() => { setView("remotea"); if (mobile) setCompanion(false); }}
            onOpenQuestions={() => { setView("questions"); setCompanion(false); }}
            setError={setError}
          />
          <RunPanel phone={phone} />
        </div>
      </div>
      {mobile && companion && <button className="chat-scrim" aria-label="Close conversation backdrop" onClick={() => setCompanion(false)} />}
      <MobileTabBar
        view={view}
        dashboard={dashboard}
        lastTaskTab={lastTaskTab}
        sidebar={sidebar}
        setView={setView}
        setTodayList={setTodayList}
        setQuery={setQuery}
        setSidebar={setSidebar}
      />
      <BugReportButton page={() => ({
          view,
          runId: remotea.panel.run,
          taskId: calendarDetail?.task_id ?? (selected && selected.id !== "new" ? selected.id : null) ?? (editors.summary?.kind === "task" ? editors.summary.record_id : null),
          recordId: openRecord,
        })}
        onOpenTask={(id) => { const task = tasks.find((t) => t.id === id); if (task) openTaskCard(task); else void openNoteTask(id); }}
      /><ChatLauncher open={companion} listening={!!voiceState && !voiceState.closed} onOpenChange={setCompanion} focus={() => { if (!voice.current) chat.focusChat(); }} />
      {activityOpen && (
        <ActivityPanel
          items={chat.work.items}
          error={chat.work.error}
          focus={activityFocus}
          onClose={() => setActivityOpen(false)}
          onRefresh={chat.work.refresh}
          onOpen={openWorkRecord}
        />
      )}
      {runsOpen && <RunsPanel onClose={() => setRunsOpen(false)} onOpenPage={() => setView("remotea")} />}
      <div className="voice-glow" ref={glowRef} aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      {voiceState && !voiceState.closed && !companion && (
        <VoiceDock
          voiceState={voiceState}
          voice={voice}
          onOpenCompanion={() => setCompanion(true)}
          onToggleVoice={() => void startVoice()}
          setError={setError}
        />
      )}
      {toast && (
        <div className="toast" role="status">
          <Check size={16} />
          {toast}
        </div>
      )}
      {listFinish.element}
      <AppDialogs
        boot={boot}
        today={today}
        busy={busy}
        error={error}
        setError={setError}
        setToast={setToast}
        tasks={tasks}
        schedules={schedules}
        notices={notices}
        projects={projects}
        organization={organization}
        noteRevision={noteRevision}
        mutate={mutate}
        load={load}
        openTaskCard={openTaskCard}
        openNote={openNote}
        openNoteTask={openNoteTask}
        openNoteConversation={chat.openNoteConversation}
        openRemoteaRun={openRemoteaRun}
        onRemoteaSetup={() => {
          remoteaActions.closeStart();
          setView("settings");
          setSettingsSection("integrations");
          setConnectionTab("remotea");
          revealSetup();
        }}
        remoteaStart={remotea.start}
        remoteaSwarm={remotea.swarm}
        closeRemoteaStart={remoteaActions.closeStart}
        closeRemoteaSwarm={remoteaActions.closeSwarm}
        openRemoteaStart={remoteaActions.openStart}
        selected={selected}
        setSelected={setSelected}
        calendarDetail={calendarDetail}
        setCalendarDetail={setCalendarDetail}
        googleEvent={googleEvent}
        setGoogleEvent={setGoogleEvent}
        noteEditor={noteEditor}
        setNoteEditor={setNoteEditor}
        bulkEditor={bulkEditor}
        setBulkEditor={setBulkEditor}
        setSelectedTaskIds={setSelectedTaskIds}
        setSelectingTasks={setSelectingTasks}
        scheduleEditor={scheduleEditor}
        setScheduleEditor={setScheduleEditor}
        reminder={reminder}
        setReminder={setReminder}
        editingMemory={editingMemory}
        setEditingMemory={setEditingMemory}
        setMemoryRevision={setMemoryRevision}
        onGoogleSettings={() => {
          setGoogleEvent(null);
          setView("settings");
          setSettingsSection("integrations");
          setConnectionTab("google");
        }}
        setupSession={setup.setupSession}
        setSetupSession={setup.setSetupSession}
        treeReview={setup.treeReview}
        setTreeReview={setup.setTreeReview}
        memoryReview={setup.memoryReview}
        setMemoryReview={setup.setMemoryReview}
        finishingSetup={setup.finishingSetup}
        setFinishingSetup={setup.setFinishingSetup}
        setupModeFor={setup.setupModeFor}
        setSetupModeFor={setup.setSetupModeFor}
        onKeepTalking={() => { setCompanion(true); chat.focusChat(); }}
        onOrganizeByHand={() => { setCompanion(false); setView("organize"); }}
        onRefreshSetup={setup.refreshSetup}
        onFinishSetup={setup.finishSetup}
        onRequestFinishSetup={setup.requestFinishSetup}
        onStartSetup={setup.startSetup}
      />
    </div></TaskCardHostContext.Provider></RecordNavigator>
  );
}
