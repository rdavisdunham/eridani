import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, postAction, flushActions } from "./api";
import { respondDecision, flushDrafts, type RunDecision } from "./RunWorkflow";
import { flushRolePreferences } from "./RunModels";
import { useAgentRefresh } from "./remotea-refresh";
import { createLoader } from "./events";
import {
  needsTargetData, PANEL_STORAGE_KEY, restorePanel, runsByTask, storedPanel,
  type NeedsTarget, type PanelState, type PendingControl, type RemoteaStatus, type Run, type UnmergedWork,
} from "./remotea-model";
import type { ModelOption } from "./RunModels";

/** Per proposal card: the last refusal and the target picker's data (null: the picker was cancelled). */
export type PendingCardState = { busy: boolean; error: string; need: NeedsTarget | null | undefined };

export type RemoteaData = {
  enabled: boolean;
  status: RemoteaStatus | null;
  /** Runs that have not settled, newest first (GET /remotea/runs?active=true). */
  activeRuns: Run[];
  runsByTask: ReadonlyMap<string, Run>;
  pending: PendingControl[];
  decisions?: RunDecision[];
  unmerged?: UnmergedWork[];
  modelCatalog?: ModelOption[] | null;
  legacyHosts?: string[];
  cards: Record<string, PendingCardState>;
  error: string;
  panel: PanelState;
  /** The task whose Run dialog is open. */
  start: string | null;
  /** The project task whose swarm plan dialog is open (Play on a project). */
  swarm?: string | null;
};
export type RemoteaActions = {
  refresh: () => void;
  refreshUnmerged: () => void;
  refreshModelCatalog: () => void;
  /** App reports boot.preferences.remotea_enabled; nothing is fetched while off. */
  setEnabled: (enabled: boolean) => void;
  openRun: (id: string) => void;
  closePanel: () => void;
  setCollapsed: (collapsed: boolean) => void;
  openStart: (taskId: string) => void;
  closeStart: () => void;
  openSwarm: (projectTaskId: string) => void;
  closeSwarm: () => void;
  /** Confirm or decline one of Dani's proposals; a confirmed start returns its run. */
  decide: (id: string, decision: "confirm" | "decline", target?: string) => Promise<Run | null>;
  cancelPicker: (id: string) => void;
};

const OFF: RemoteaData = { enabled: false, status: null, activeRuns: [], runsByTask: new Map(), pending: [], decisions: [], unmerged: [], modelCatalog: null, legacyHosts: [], cards: {}, error: "",
  panel: { run: null, collapsed: false }, start: null };
const noop = () => {};
const NO_ACTIONS: RemoteaActions = { refresh: noop, refreshUnmerged: noop, refreshModelCatalog: noop, setEnabled: noop, openRun: noop, closePanel: noop, setCollapsed: noop, openStart: noop, closeStart: noop,
  openSwarm: noop, closeSwarm: noop, decide: async () => null, cancelPicker: noop };

export const RemoteaDataContext = createContext<RemoteaData>(OFF);
export const RemoteaActionsContext = createContext<RemoteaActions>(NO_ACTIONS);
export const useRemotea = () => useContext(RemoteaDataContext);
export const useRemoteaActions = () => useContext(RemoteaActionsContext);

/** The open decisions from `/remotea/decisions` (its key is `decisions`; `items` is accepted from older servers). */
export function decisionList(value: { decisions?: RunDecision[]; items?: RunDecision[] }): RunDecision[] {
  return value.decisions ?? value.items ?? [];
}

function readStored() {
  try { return sessionStorage.getItem(PANEL_STORAGE_KEY); } catch { return null; }
}
function writeStored(value: string | null) {
  try { if (value) sessionStorage.setItem(PANEL_STORAGE_KEY, value); else sessionStorage.removeItem(PANEL_STORAGE_KEY); } catch { /* private mode */ }
}
const message = (e: unknown) => (e as Error).message || "Something went wrong.";

/** One place that knows remotea's state for the whole app: the server, active runs, Dani's open proposals and which
 * run the side panel shows. Rows, the Runs button, the chat drawer and the remotea page read it; nothing else polls. */
export function RemoteaProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<RemoteaStatus | null>(null);
  const [activeRuns, setActiveRuns] = useState<Run[]>([]);
  const [pending, setPending] = useState<PendingControl[]>([]);
  const [decisions, setDecisions] = useState<RunDecision[]>([]);
  const [unmerged, setUnmerged] = useState<UnmergedWork[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ModelOption[] | null>(null);
  const [legacyHosts, setLegacyHosts] = useState<string[]>([]);
  const [cards, setCards] = useState<Record<string, PendingCardState>>({});
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<PanelState>(() => restorePanel(location.search, readStored()));
  const [start, setStart] = useState<string | null>(null);
  const [swarm, setSwarm] = useState<string | null>(null);

  const refreshLoader = useMemo(() => createLoader(async ({ current }) => {
    if (!enabled) return;
    void flushActions();
    void flushDrafts();
    void flushRolePreferences();
    const [s, r, p, d] = await Promise.allSettled([
      api<RemoteaStatus>("/remotea/status"),
      api<{ items: Run[] }>("/remotea/runs?active=true&limit=100"),
      api<{ items: PendingControl[] }>("/remotea/pending"),
      api<{ decisions?: RunDecision[]; items?: RunDecision[] }>("/remotea/decisions"),
    ]);
    if (!current()) return;
    // The route answers {decisions}; reading `items` left this undefined and broke Confirm and Decline.
    if (d.status === "fulfilled") setDecisions(decisionList(d.value));
    if (s.status === "fulfilled") setStatus(s.value);
    if (r.status === "fulfilled") setActiveRuns(r.value.items);
    if (p.status === "fulfilled") {
      setPending(p.value.items);
      const open = new Set(p.value.items.map(item => item.id));
      setCards(current => Object.fromEntries(Object.entries(current).filter(([id]) => open.has(id))));
    }
    const failed = [s, r, p].find((x): x is PromiseRejectedResult => x.status === "rejected");
    setError(failed ? message(failed.reason) : "");
  }), [enabled]);
  useEffect(() => () => refreshLoader.cancel(), [refreshLoader]);
  const unmergedLoader = useMemo(() => createLoader(async ({ current }) => {
    if (!enabled) return;
    try {
      const result = await api<{ items: UnmergedWork[] }>("/remotea/unmerged");
      if (current()) setUnmerged(result.items);
    } catch {
      if (current()) setUnmerged([]);
    }
  }), [enabled]);
  useEffect(() => () => unmergedLoader.cancel(), [unmergedLoader]);
  const modelCatalogLoader = useMemo(() => createLoader(async ({ current }) => {
    if (!enabled) return;
    try {
      const result = await api<{ models: ModelOption[]; legacy_hosts?: string[] }>("/remotea/model-catalog");
      if (current() && Array.isArray(result.models)) {
        setModelCatalog(result.models);
        setLegacyHosts(result.legacy_hosts ?? []);
      }
    } catch {
      /* Keep previous or legacy null catalog on transient failure. */
    }
  }), [enabled]);
  useEffect(() => () => modelCatalogLoader.cancel(), [modelCatalogLoader]);
  const refresh = useCallback(() => {
    if (enabled) void refreshLoader.request({ immediate: true });
  }, [enabled, refreshLoader]);
  const refreshUnmerged = useCallback(() => {
    if (enabled) void unmergedLoader.request({ immediate: true });
  }, [enabled, unmergedLoader]);
  const refreshModelCatalog = useCallback(() => {
    if (enabled) void modelCatalogLoader.request({ immediate: true });
  }, [enabled, modelCatalogLoader]);
  useEffect(() => {
    if (!enabled) {
      setStatus(null); setActiveRuns([]); setPending([]); setDecisions([]);
      setUnmerged([]); setModelCatalog(null); setLegacyHosts([]);
    }
    refresh();
  }, [enabled, refresh]);
  useAgentRefresh(refresh);
  useEffect(() => { window.addEventListener("online", refresh); return () => window.removeEventListener("online", refresh); }, [refresh]);

  const byTask = useMemo(() => runsByTask(activeRuns), [activeRuns]);
  const actions = useMemo<RemoteaActions>(() => ({
    refresh,
    refreshUnmerged,
    refreshModelCatalog,
    setEnabled,
    openRun: id => { setPanel({ run: id, collapsed: false }); writeStored(null); },
    closePanel: () => setPanel(p => ({ ...p, run: null })),
    setCollapsed: collapsed => setPanel(p => { const next = { ...p, collapsed }; writeStored(storedPanel(next)); return next; }),
    openStart: taskId => setStart(taskId),
    closeStart: () => setStart(null),
    openSwarm: taskId => setSwarm(taskId),
    closeSwarm: () => setSwarm(null),
    cancelPicker: id => setCards(c => ({ ...c, [id]: { busy: false, error: "", need: null } })),
    decide: async (id, decision, target) => {
      setCards(c => ({ ...c, [id]: { busy: true, error: "", need: c[id]?.need } }));
      try {
        const shared = decisions.find(d => d.id === id);
        const values = target ? { execution_target_id: target } : {};
        const response = shared ? await respondDecision<{ result?: { run?: Run | null } }>(shared, decision, values) : null;
        const result = response ? response.result : await postAction<{ run?: Run | null }>(`/remotea/pending/${id}/${decision}`, values);
        setCards(c => { const { [id]: _, ...rest } = c; return rest; });
        return result?.run ?? null;
      } catch (e) {
        const need = e instanceof ApiError && e.code === "NEEDS_TARGET" ? needsTargetData(e.data) : null;
        setCards(c => ({ ...c, [id]: { busy: false, error: need ? "" : message(e), need: need ?? c[id]?.need } }));
        return null;
      } finally { refresh(); }
    },
  }), [refresh, refreshUnmerged, refreshModelCatalog, decisions]);
  const data = useMemo<RemoteaData>(() => ({ enabled, status, activeRuns, runsByTask: byTask, pending, decisions, unmerged, modelCatalog, legacyHosts, cards, error, panel, start, swarm }),
    [enabled, status, activeRuns, byTask, pending, decisions, unmerged, modelCatalog, legacyHosts, cards, error, panel, start, swarm]);
  return <RemoteaActionsContext.Provider value={actions}><RemoteaDataContext.Provider value={data}>{children}</RemoteaDataContext.Provider></RemoteaActionsContext.Provider>;
}
