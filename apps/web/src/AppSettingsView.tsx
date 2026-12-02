import { lazy, Suspense } from "react";
import { SharingSettings } from "./Accounts";
import { api } from "./api";
import { SettingsPanel } from "./components";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { GoogleSettings } from "./GoogleSettings";
import { Onboarding } from "./Onboarding";
import { SettingsGroup, SettingsLayout, SettingRow } from "./SettingsLayout";
import { SourceColorSettings } from "./SourceDetails";
import { PlannerGuide } from "./ux";
import { VOICE_IDLE_SECONDS } from "./voice-idle";
import { recognitionType } from "./wake-word";
import type { ConnectionTab } from "./connection-tabs";
import type { SettingsSection } from "./settings-sections";
import type { SetupFocus, SetupMode, SetupSession } from "./setup-model";
import type { Bootstrap } from "./types";
import type { VoiceState } from "./voice";
import type { ForegroundVoiceState, VoiceCoordinator } from "./voice-coordinator";

const LinearSettings = lazy(() => import("./Linear").then((m) => ({ default: m.LinearSettings })));
const BotSettings = lazy(() => import("./BotSettings").then((m) => ({ default: m.BotSettings })));
const RoutingReviewPanel = lazy(() => import("./PlannerPreferences").then((m) => ({ default: m.RoutingReviewPanel })));
const SchedulingPreferences = lazy(() => import("./PlannerPreferences").then((m) => ({ default: m.SchedulingPreferences })));
const NotificationPreferences = lazy(() => import("./PlannerPreferences").then((m) => ({ default: m.NotificationPreferences })));
const ThemeSetting = lazy(() => import("./PlannerPreferences").then((m) => ({ default: m.ThemeSetting })));
const TaskArchivePreferences = lazy(() => import("./TaskArchivePreferences").then((m) => ({ default: m.TaskArchivePreferences })));
const RemoteaSettings = lazy(() => import("./Remotea").then((m) => ({ default: m.RemoteaSettings })));

type Props = {
  boot: Bootstrap;
  setBoot: React.Dispatch<React.SetStateAction<Bootstrap | null>>;
  personal: boolean;
  meetingsOn: boolean;
  busy: boolean;
  noteRevision: number;
  settingsSection: SettingsSection;
  setSettingsSection: (section: SettingsSection) => void;
  connectionTab: ConnectionTab;
  setConnectionTab: (tab: ConnectionTab) => void;
  density: "compact" | "comfortable";
  setDensity: (density: "compact" | "comfortable") => void;
  voiceState: VoiceState | null;
  voiceName: string;
  setVoiceName: (name: string) => void;
  wakeEnabled: boolean;
  setWakeEnabled: (enabled: boolean) => void;
  wakeStatus: string;
  wakeRuntime: ForegroundVoiceState;
  coordinator: React.MutableRefObject<VoiceCoordinator | null>;
  setupSession: SetupSession | null;
  onStartSetup: (mode: SetupMode, focus?: SetupFocus) => Promise<void>;
  onLoad: () => Promise<unknown>;
  onOpenNoteTask: (id: string) => Promise<void>;
  onEnablePush: () => Promise<void>;
  mutate: (tool: string, args: unknown, success: string) => Promise<unknown>;
};

export function AppSettingsView({
  boot,
  setBoot,
  personal,
  meetingsOn,
  busy,
  noteRevision,
  settingsSection,
  setSettingsSection,
  connectionTab,
  setConnectionTab,
  density,
  setDensity,
  voiceState,
  voiceName,
  setVoiceName,
  wakeEnabled,
  setWakeEnabled,
  wakeStatus,
  wakeRuntime,
  coordinator,
  setupSession,
  onStartSetup,
  onLoad,
  onOpenNoteTask,
  onEnablePush,
  mutate,
}: Props) {
  return (
    <SettingsLayout section={settingsSection} onChange={setSettingsSection}>
      <Suspense fallback={<p className="subtle" role="status">Loading…</p>}>
        {settingsSection === "sharing" && <SharingSettings />}
        {settingsSection === "organization" && !boot.workspace?.id && (
          <>
            <Onboarding
              rerunFocus="organization"
              onChanged={() => void onLoad()}
              onTalk={onStartSetup}
              setup={setupSession}
              voiceAvailable={!!boot.capabilities.voice}
            />
            <SchedulingPreferences />
            <RoutingReviewPanel />
          </>
        )}
        {settingsSection === "organization" && (
          <TaskArchivePreferences
            enabled={boot.preferences.auto_archive_finished_tasks !== false}
            canEdit={!boot.workspace?.id || boot.workspace.role === "owner"}
            shared={!!boot.workspace?.id}
            onChanged={() => void onLoad()}
          />
        )}
        {settingsSection === "notifications" && !boot.workspace?.id && (
          <NotificationPreferences />
        )}
        {boot.workspace?.id &&
          ["profile", "organization", "notifications", "privacy", "system", "integrations"].includes(
            settingsSection,
          ) && (
            <p className="footnote">
              Switch to Personal to manage your profile, memory, notifications and connected accounts.
            </p>
          )}
        {settingsSection === "profile" && (
          <SettingsGroup className="density-setting" title="Display">
            <ThemeSetting />
            {!boot.workspace?.id && <SourceColorSettings />}
            <SettingRow as="label" label="Display density" hint="Compact fits more rows on screen.">
              <select
                aria-label="Display density"
                value={density}
                onChange={(e) => setDensity(e.target.value as typeof density)}
              >
                <option value="compact">Compact</option>
                <option value="comfortable">Comfortable</option>
              </select>
            </SettingRow>
            <PlannerGuide />
          </SettingsGroup>
        )}
        {settingsSection === "voice" && (
          <SettingsGroup
            className="voice-settings"
            title="Voice & conversation"
            description={
              "Choose how Dani sounds on this device. Changes apply to the next voice session. Voice ends after " +
              VOICE_IDLE_SECONDS +
              " quiet seconds after speech, playback and task activity finish."
            }
          >
            {voiceState && !voiceState.closed && (
              <p className="settings-callout">
                End the active voice session before changing its voice.
              </p>
            )}
            <SettingRow
              label="Voice"
              hint={
                "Task agent: " +
                (boot.agent_model || "gpt-5.6-luna") +
                ". GPT-Live delegates task work to this agent using your saved records and tools."
              }
            >
              <select
                aria-label="Voice"
                value={voiceName}
                disabled={!!voiceState && !voiceState.closed}
                onChange={(e) => {
                  setVoiceName(e.target.value);
                  localStorage.setItem("eri-voice-live", e.target.value);
                }}
              >
                {(boot.voice_options?.live?.voices ?? ["marin"]).map((name) => (
                  <option key={name} value={name}>
                    {name.charAt(0).toUpperCase() + name.slice(1)}
                  </option>
                ))}
              </select>
            </SettingRow>
            <SettingRow
              as="label"
              className="switch-row"
              label="Wake word"
              hint={
                <>
                  Remembered for this account on this device. Uses the browser speech service and microphone while foreground wake is enabled. Say “Dani” or “Hey, Dani” (DAN-ee or DAH-nee).{" "}
                  {wakeEnabled
                    ? voiceState && !voiceState.closed
                      ? "Paused during voice."
                      : wakeStatus
                    : wakeStatus ||
                      (recognitionType()
                        ? "Opt in. Uses the browser speech service while the page is open."
                        : "Unavailable in this browser.")}
                </>
              }
            >
              <input
                type="checkbox"
                className="switch"
                role="switch"
                aria-label="“Dani” or “Hey, Dani”"
                checked={wakeEnabled}
                disabled={!recognitionType() && !wakeEnabled}
                onChange={(e) => {
                  setWakeEnabled(e.target.checked);
                  void coordinator.current?.enable(e.target.checked, true);
                }}
              />
            </SettingRow>
            {wakeEnabled && ["needs_gesture", "permission_blocked"].includes(wakeRuntime) && (
              <button
                type="button"
                onClick={() => {
                  if (coordinator.current) void coordinator.current.enable(true, true);
                  else location.reload();
                }}
              >
                Retry wake
              </button>
            )}
          </SettingsGroup>
        )}
        {settingsSection === "integrations" && (
          <ConnectionsSettings
            key={boot.workspace?.id ?? boot.account_id}
            tab={connectionTab}
            onTab={setConnectionTab}
            meetings={!boot.workspace?.id && meetingsOn}
            panels={{
              agents: (
                <BotSettings
                  personal={personal}
                  canDesign={!boot.workspace?.id || boot.workspace?.role === "owner"}
                  key={boot.workspace?.id ?? boot.account_id}
                  workspace={boot.workspace?.name ?? "Personal"}
                  readOnly={boot.workspace?.role === "viewer"}
                />
              ),
              remotea: (
                <RemoteaSettings
                  key={"remotea-" + (boot.workspace?.id ?? boot.account_id)}
                  readOnly={boot.workspace?.role === "viewer"}
                  onChanged={() => {
                    void api<Bootstrap>("/bootstrap").then(setBoot);
                  }}
                />
              ),
              ...(!boot.workspace?.id
                ? {
                    linear: (
                      <LinearSettings
                        revision={noteRevision}
                        mutate={mutate}
                        onOpenTask={(id) => void onOpenNoteTask(id)}
                      />
                    ),
                    google: (
                      <GoogleSettings
                        revision={noteRevision}
                        voiceActive={!!voiceState && !voiceState.closed}
                        mutate={mutate}
                      />
                    ),
                  }
                : {}),
            }}
          />
        )}
        {settingsSection !== "sharing" && !boot.workspace?.id && (
          <SettingsPanel
            section={settingsSection}
            boot={boot}
            busy={busy}
            onSave={async (args) => {
              await mutate("settings.update", args, "Preferences saved");
              const data = await api<Bootstrap>("/bootstrap");
              setBoot(data);
            }}
            onPush={onEnablePush}
          />
        )}
      </Suspense>
    </SettingsLayout>
  );
}
