import { AudioLines, CalendarDays, Ellipsis, FolderTree, Inbox as InboxIcon, ListChecks, NotebookPen, SquareTerminal, Sun } from "lucide-react";
import { AccountSwitcher } from "./Accounts";
import { post } from "./api";
import type { useEditorBridge } from "./editor-control";
import { ProfileMenu } from "./ProfileMenu";
import { isTaskTab, type TaskTab } from "./task-presets";
import type { Bootstrap, View } from "./types";
import { BrandMark, matchesMaxWidth, PHONE_MAX_WIDTH } from "./ux";
import type { Voice } from "./voice";
import type { VoiceCoordinator } from "./voice-coordinator";

const nav: { id: View; label: string; icon: typeof Sun; tab?: boolean }[] = [
  { id: "today", label: "Today", icon: Sun, tab: true },
  { id: "all", label: "Tasks", icon: ListChecks, tab: true },
  { id: "organize", label: "Organization", icon: FolderTree },
  { id: "calendar", label: "Calendar", icon: CalendarDays, tab: true },
  { id: "notes", label: "Notes", icon: NotebookPen, tab: true },
];
const remoteaNav = { id: "remotea" as View, label: "remotea", icon: SquareTerminal };
const meetingsNav = { id: "meetings" as View, label: "Meetings", icon: AudioLines };
const needsNav = { id: "needs" as View, label: "Needs you", icon: InboxIcon };

type SidebarProps = {
  boot: Bootstrap;
  view: View;
  setView: (view: View) => void;
  dashboard: boolean;
  setTodayList: (value: boolean) => void;
  lastTaskTab: React.MutableRefObject<TaskTab>;
  todayCount: number;
  openCount: number;
  needsCount: number;
  meetingsOn: boolean;
  sidebar: boolean;
  setSidebar: (open: boolean) => void;
  setQuery: (query: string) => void;
  setMeetingSource: (source: string | null) => void;
  setSettingsSection: (section: "sharing") => void;
  editors: ReturnType<typeof useEditorBridge>;
  coordinator: React.MutableRefObject<VoiceCoordinator | null>;
  voice: React.MutableRefObject<Voice | null>;
  workspaceSwitching: React.MutableRefObject<boolean>;
  onLogout: () => Promise<void>;
};

export function AppSidebar({
  boot,
  view,
  setView,
  dashboard,
  setTodayList,
  lastTaskTab,
  todayCount,
  openCount,
  needsCount,
  meetingsOn,
  sidebar,
  setSidebar,
  setQuery,
  setMeetingSource,
  setSettingsSection,
  editors,
  coordinator,
  voice,
  workspaceSwitching,
  onLogout,
}: SidebarProps) {
  const items = [
    nav[0],
    ...(boot.workspace?.id ? [] : [needsNav]),
    ...nav.slice(1),
    ...(meetingsOn ? [meetingsNav] : []),
    ...(boot.preferences.remotea_enabled ? [remoteaNav] : []),
  ];

  return (
    <aside className={"sidebar " + (sidebar ? "open" : "")} aria-label="Sidebar">
      <a
        className="brand"
        href="/"
        onClick={(e) => {
          e.preventDefault();
          setView("today");
          setSidebar(false);
        }}
      >
        <BrandMark size={28} />
        <span className="brand-word">eridani</span>
        <span className="sr-only">
          {boot.workspace?.id ? "Shared workspace" : "Personal workspace"}
        </span>
      </a>
      <nav aria-label="Main">
        {items.map((item) => {
          const current =
            item.id === "today"
              ? dashboard
              : item.id === "all"
                ? isTaskTab(view) && !dashboard
                : view === item.id;
          const count =
            item.id === "today"
              ? todayCount
              : item.id === "all"
                ? openCount
                : item.id === "needs"
                  ? needsCount
                  : 0;
          return (
            <button
              key={item.id}
              aria-label={item.label}
              aria-current={current ? "page" : undefined}
              className={current ? "nav-item active" : "nav-item"}
              onClick={() => {
                setView(
                  item.id === "all"
                    ? lastTaskTab.current === "today"
                      ? "inbox"
                      : lastTaskTab.current
                    : item.id,
                );
                if (item.id === "today") setTodayList(false);
                if (item.id === "meetings") setMeetingSource(null);
                setQuery("");
                setSidebar(false);
              }}
            >
              <item.icon size={18} aria-hidden="true" />
              <span>{item.label}</span>
              {count > 0 && (
                <span className="nav-count" aria-hidden="true">
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <div className="sidebar-bottom">
        <AccountSwitcher
          onSharing={() => {
            setView("settings");
            setSettingsSection("sharing");
            setSidebar(false);
          }}
          onSwitch={async (id) => {
            const activeEditor = editors.current();
            if (activeEditor?.auto_save) await activeEditor.beforeLeave?.();
            else if (activeEditor?.dirty) {
              throw new Error(
                "Finish or discard the current form before switching workspaces.",
              );
            }
            await coordinator.current?.suspendContext();
            await voice.current?.stop();
            workspaceSwitching.current = true;
            try {
              await post("/accounts/switch", { workspace_id: id });
            } catch (e) {
              workspaceSwitching.current = false;
              void coordinator.current?.resume();
              throw e;
            }
            sessionStorage.removeItem("jarvis-conversation");
            location.assign("/?view=tasks");
          }}
        />
        <ProfileMenu
          name={boot.name}
          view={view}
          personal={!boot.workspace?.id}
          navigationOpen={sidebar}
          onNavigate={(target) => {
            setView(target);
            setQuery("");
            setSidebar(false);
            if (matchesMaxWidth(PHONE_MAX_WIDTH)) {
              document
                .querySelector<HTMLButtonElement>(".mobile-menu")
                ?.focus({ preventScroll: true });
            }
          }}
          onLogout={onLogout}
        />
      </div>
    </aside>
  );
}

export function MobileTabBar({
  view,
  dashboard,
  lastTaskTab,
  sidebar,
  setView,
  setTodayList,
  setQuery,
  setSidebar,
}: {
  view: View;
  dashboard: boolean;
  lastTaskTab: React.MutableRefObject<TaskTab>;
  sidebar: boolean;
  setView: (view: View) => void;
  setTodayList: (value: boolean) => void;
  setQuery: (query: string) => void;
  setSidebar: (open: boolean) => void;
}) {
  return (
    <div className="tabbar" role="navigation" aria-label="Phone navigation">
      {nav
        .filter((item) => item.tab)
        .map((item) => {
          const current =
            item.id === "today"
              ? dashboard
              : item.id === "all"
                ? isTaskTab(view) && !dashboard
                : view === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={"tabbar-item" + (current ? " active" : "")}
              aria-current={current ? "page" : undefined}
              onClick={() => {
                setView(
                  item.id === "all"
                    ? lastTaskTab.current === "today"
                      ? "inbox"
                      : lastTaskTab.current
                    : item.id,
                );
                if (item.id === "today") setTodayList(false);
                setQuery("");
                setSidebar(false);
              }}
            >
              <item.icon size={22} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      <button
        type="button"
        className={"tabbar-item mobile-menu" + (sidebar ? " active" : "")}
        aria-label="Open navigation"
        aria-expanded={sidebar}
        onClick={() => setSidebar(true)}
      >
        <Ellipsis size={22} aria-hidden="true" />
        <span aria-hidden="true">More</span>
      </button>
    </div>
  );
}
