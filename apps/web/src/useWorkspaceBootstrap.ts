import { useCallback, useEffect, useRef, useState } from "react";
import { api, post, setCsrf, setDevice } from "./api";
import { backoff } from "./connectivity";
import { createLoader, signalScope, subscribeEvents } from "./events";
import { startMonitoring } from "./monitoring";
import { dayInZone } from "./components";
import { readFinishedTasks } from "./task-finished";
import type { Organization } from "./productivity";
import type { Bootstrap, ChatMessage, Memory, Notice, Project, Schedule, Task } from "./types";

export type UseWorkspaceBootstrapDeps = {
  boot: Bootstrap | null;
  setBoot: React.Dispatch<React.SetStateAction<Bootstrap | null>>;
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;
  bootOutage: boolean;
  setBootOutage: React.Dispatch<React.SetStateAction<boolean>>;
  bootFailures: React.MutableRefObject<number>;
  reachable: boolean;
  onBootstrapError: (error: unknown) => void;
  setTasks: React.Dispatch<React.SetStateAction<Task[]>>;
  setDailyFinished: React.Dispatch<React.SetStateAction<Task[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<Schedule[]>>;
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  setOrganization: React.Dispatch<React.SetStateAction<Organization>>;
  setNotices: React.Dispatch<React.SetStateAction<Notice[]>>;
  setNoteRevision: React.Dispatch<React.SetStateAction<number>>;
  setMemoryRevision: React.Dispatch<React.SetStateAction<number>>;
  setSetupSignal: React.Dispatch<React.SetStateAction<number>>;
  setCalendarDay: React.Dispatch<React.SetStateAction<string>>;
  setCalendarDetail: (detail: null) => void;
  setError: (message: string) => void;
  setBusy: (busy: boolean) => void;
  conversationRef: React.MutableRefObject<string | null>;
  setActiveConversation: React.Dispatch<React.SetStateAction<string | null>>;
  setConversationHistoryOff: React.Dispatch<React.SetStateAction<boolean>>;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setMemories: React.Dispatch<React.SetStateAction<Memory[]>>;
  workspaceSwitching: React.MutableRefObject<boolean>;
  onStopVoice: () => Promise<void> | void;
  onDisposeVoiceCoordinator: () => Promise<void> | void;
};

export function useWorkspaceBootstrap(deps: UseWorkspaceBootstrapDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [syncWarning, setSyncWarning] = useState("");
  const [localDay, setLocalDay] = useState(() => dayInZone("UTC"));
  const prefetchedBoot = useRef<Bootstrap | null>(null);
  const loader = useRef<ReturnType<typeof createLoader> | null>(null);

  if (!loader.current) {
    loader.current = createLoader(async ({ revision, current }) => {
      const preferences = prefetchedBoot.current ?? (await api<Bootstrap>("/bootstrap"));
      prefetchedBoot.current = null;
      const [taskData, scheduleData, noticeData, projectData] = await Promise.all([
        api<{ items: Task[]; next_cursor: string | null }>("/tasks?limit=200"),
        api<{ items: Schedule[]; next_cursor?: string | null }>("/schedules"),
        api<{ items: Notice[] }>("/notifications"),
        api<Organization>("/organization"),
      ]);
      const finished = await readFinishedTasks(
        dayInZone(preferences.preferences.timezone),
        preferences.preferences.timezone,
        current,
      );
      let items = taskData.items;
      let cursor = taskData.next_cursor;
      while (cursor && current()) {
        const page = await api<{ items: Task[]; next_cursor: string | null }>(
          "/tasks?limit=200&before=" + cursor,
        );
        items = [...items, ...page.items];
        cursor = page.next_cursor;
      }
      let scheduleItems = scheduleData.items;
      let scheduleCursor = scheduleData.next_cursor;
      while (scheduleCursor && current()) {
        const page = await api<{ items: Schedule[]; next_cursor?: string | null }>(
          "/schedules?before=" + scheduleCursor,
        );
        scheduleItems = [...scheduleItems, ...page.items];
        scheduleCursor = page.next_cursor;
      }
      // A superseded (cancelled) load must not overwrite newer state.
      if (!current()) return;
      const d = depsRef.current;
      d.setBoot(preferences);
      d.setTasks(items);
      d.setDailyFinished(finished);
      d.setSchedules(scheduleItems);
      d.setProjects(projectData.projects);
      d.setOrganization(projectData);
      d.setNotices(noticeData.items);
      if (revision) d.setNoteRevision((n) => n + 1);
      return preferences.event_cursor;
    });
  }

  /** Explicit reload (user action or local change): immediate, refreshes dependent views. */
  const load = useCallback((initialBoot?: Bootstrap) => {
    if (initialBoot) prefetchedBoot.current = initialBoot;
    return loader.current!.request({ immediate: true, revision: true });
  }, []);

  useEffect(() => {
    const zone = deps.boot?.preferences.timezone;
    if (!zone) return;
    const checkDay = () => setLocalDay(dayInZone(zone));
    checkDay();
    const timer = window.setInterval(checkDay, 30_000);
    document.addEventListener("visibilitychange", checkDay);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkDay);
    };
  }, [deps.boot?.preferences.timezone]);

  useEffect(() => {
    if (deps.boot) void load().catch(() => {});
  }, [localDay, load]);

  const initialize = useCallback(async () => {
    const d = depsRef.current;
    try {
      const info = await api<Bootstrap>("/bootstrap");
      setCsrf(info.csrf);
      setDevice(info.device_id);
      setLocalDay(dayInZone(info.preferences.timezone));
      d.setCalendarDay((day) => day || dayInZone(info.preferences.timezone));
      const saved = sessionStorage.getItem("jarvis-conversation");
      if (saved && !d.conversationRef.current) {
        try {
          const conversation = await api<{
            id: string;
            private: boolean;
            messages: ChatMessage[];
          }>("/conversations/" + saved);
          d.conversationRef.current = conversation.id;
          d.setActiveConversation(conversation.id);
          d.setConversationHistoryOff(conversation.private);
          d.setMessages(conversation.messages);
        } catch {
          sessionStorage.removeItem("jarvis-conversation");
        }
      }
      await load(info);
      d.setError("");
      d.bootFailures.current = 0;
      d.setBootOutage(false);
      void startMonitoring(info.sentry_dsn);
    } catch (e) {
      d.onBootstrapError(e);
      d.setBoot(null);
    } finally {
      d.setLoading(false);
    }
  }, [load]);

  useEffect(() => {
    void initialize();
    return () => {
      void depsRef.current.onStopVoice();
    };
  }, [initialize]);

  // connectivity.ts probes with backoff; when the API answers again, retry the first load.
  useEffect(() => {
    if (!deps.bootOutage || !deps.reachable) return;
    const timer = setTimeout(
      () => void initialize(),
      deps.bootFailures.current > 1 ? backoff(deps.bootFailures.current - 2) : 0,
    );
    return () => clearTimeout(timer);
  }, [deps.bootOutage, deps.reachable, initialize]);

  // Signed in through an outage: refresh what may have changed meanwhile once the API is back.
  const wasReachable = useRef(true);
  useEffect(() => {
    const recovered = deps.reachable && !wasReachable.current;
    wasReachable.current = deps.reachable;
    if (recovered && deps.boot) void load().catch(() => {});
  }, [deps.reachable]);

  useEffect(() => {
    let recovering = false;
    const recover = (event: Event) => {
      const d = depsRef.current;
      if (recovering || d.workspaceSwitching.current) return;
      recovering = true;
      const closing = d.onDisposeVoiceCoordinator();
      d.setTasks([]);
      d.setProjects([]);
      d.setMemories([]);
      d.setMessages([]);
      d.setCalendarDetail(null);
      d.setBoot(null);
      void (async () => {
        try {
          await closing;
          await d.onStopVoice();
          if ((event as CustomEvent).detail !== "WORKSPACE_CHANGED") {
            await post("/accounts/switch", { workspace_id: null });
          }
        } finally {
          sessionStorage.removeItem("jarvis-conversation");
          location.assign("/?view=tasks");
        }
      })();
    };
    window.addEventListener("eri-access-ended", recover);
    return () => window.removeEventListener("eri-access-ended", recover);
  }, []);

  const eventScope = deps.boot
    ? deps.boot.account_id + ":" + (deps.boot.workspace?.id ?? "personal")
    : "";
  const eventCursor = useRef(0);
  eventCursor.current = deps.boot?.event_cursor ?? 0;

  useEffect(() => {
    if (!eventScope) return;
    const loads = loader.current!;
    // A new scope starts from that scope's cursor; earlier snapshots say nothing about it.
    loads.reset();
    let online = false;
    const stopEvents = subscribeEvents(
      eventCursor.current,
      (signal) => {
        const d = depsRef.current;
        const scope = signalScope(signal);
        if (scope.memory) d.setMemoryRevision((v) => v + 1);
        if (scope.setup) d.setSetupSignal((v) => v + 1);
        if (!scope.load && !scope.revision) return;
        void loads
          .request({
            revision: scope.revision,
            cursor: signal.reason === "event" ? signal.id : undefined,
          })
          .catch(() => setSyncWarning("Task updates are reconnecting…"));
      },
      (connected) => {
        online = connected;
        setSyncWarning(
          connected
            ? ""
            : "Live task updates are reconnecting. Voice can continue.",
        );
      },
    );
    // Fallback poll only while the change feed is down (or the tab was hidden).
    const timer = setInterval(() => {
      if (online || document.hidden) return;
      loads
        .request({ revision: true })
        .then(() => setSyncWarning(""))
        .catch(() => {});
    }, 30000);
    return () => {
      stopEvents();
      clearInterval(timer);
    };
  }, [eventScope]);

  return {
    load,
    initialize,
    syncWarning,
    setSyncWarning,
  };
}
