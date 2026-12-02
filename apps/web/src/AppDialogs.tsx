import { lazy, Suspense } from "react";
import { BulkTaskDialog } from "./BulkTaskDialog";
import { ReminderDialog, TaskDialog } from "./components";
import { MemoryEditor } from "./MemoryEditor";
import { blankNote, NoteEditor, TaskNotes, type NoteRecord } from "./Notes";
import type { Organization } from "./productivity";
import { ScheduleDialog } from "./ScheduleDialog";
import { SetupFinishDialog, SetupModeDialog } from "./SetupDialogs";
import { SetupMemoryReview } from "./SetupMemoryReview";
import { SetupTreeReview } from "./SetupTreeReview";
import type { OrganizationProposal, SetupFocus, SetupMode, SetupSession } from "./setup-model";
import { TaskDetails } from "./TaskDetails";
import type { Bootstrap, CalendarEntry, Memory, Notice, Project, Schedule, Task } from "./types";

const CalendarDetails = lazy(() => import("./CalendarDetails").then((m) => ({ default: m.CalendarDetails })));
const GoogleEventDialog = lazy(() => import("./GoogleEventDialog").then((m) => ({ default: m.GoogleEventDialog })));
const PlanningDialog = lazy(() => import("./PlanningDialog").then((m) => ({ default: m.PlanningDialog })));
const LinearTask = lazy(() => import("./Linear").then((m) => ({ default: m.LinearTask })));
const RunTaskDialog = lazy(() => import("./RunTaskDialog").then((m) => ({ default: m.RunTaskDialog })));
const SwarmDialog = lazy(() => import("./Swarm").then((m) => ({ default: m.SwarmDialog })));

type Props = {
  boot: Bootstrap;
  today: string;
  busy: boolean;
  error: string;
  setError: (message: string) => void;
  setToast: (message: string) => void;
  tasks: Task[];
  schedules: Schedule[];
  notices: Notice[];
  projects: Project[];
  organization: Organization;
  noteRevision: number;
  mutate: <T>(tool: string, args: unknown, success: string) => Promise<T | undefined>;
  load: () => Promise<unknown>;
  openTaskCard: (task: Task) => void;
  openNote: (id: string) => Promise<void>;
  openNoteTask: (id: string) => Promise<void>;
  openNoteConversation: (id: string) => Promise<void>;
  openRemoteaRun: (run: string | null) => void;
  onRemoteaSetup: () => void;
  remoteaStart: string | null | undefined;
  remoteaSwarm: string | null | undefined;
  closeRemoteaStart: () => void;
  closeRemoteaSwarm: () => void;
  openRemoteaStart: (id: string) => void;
  selected: Task | null;
  setSelected: React.Dispatch<React.SetStateAction<Task | null>>;
  calendarDetail: CalendarEntry | null;
  setCalendarDetail: React.Dispatch<React.SetStateAction<CalendarEntry | null>>;
  googleEvent: CalendarEntry | null;
  setGoogleEvent: React.Dispatch<React.SetStateAction<CalendarEntry | null>>;
  noteEditor: NoteRecord | null;
  setNoteEditor: React.Dispatch<React.SetStateAction<NoteRecord | null>>;
  bulkEditor: Task[] | null;
  setBulkEditor: React.Dispatch<React.SetStateAction<Task[] | null>>;
  setSelectedTaskIds: React.Dispatch<React.SetStateAction<string[]>>;
  setSelectingTasks: React.Dispatch<React.SetStateAction<boolean>>;
  scheduleEditor: { schedule: Schedule | null; date?: string; task?: Task | null } | null;
  setScheduleEditor: React.Dispatch<
    React.SetStateAction<{ schedule: Schedule | null; date?: string; task?: Task | null } | null>
  >;
  reminder: boolean;
  setReminder: React.Dispatch<React.SetStateAction<boolean>>;
  editingMemory: Memory | null;
  setEditingMemory: React.Dispatch<React.SetStateAction<Memory | null>>;
  setMemoryRevision: React.Dispatch<React.SetStateAction<number>>;
  onGoogleSettings: () => void;
  // Setup modals
  setupSession: SetupSession | null;
  setSetupSession: React.Dispatch<React.SetStateAction<SetupSession | null>>;
  treeReview: OrganizationProposal | null;
  setTreeReview: React.Dispatch<React.SetStateAction<OrganizationProposal | null>>;
  memoryReview: boolean;
  setMemoryReview: React.Dispatch<React.SetStateAction<boolean>>;
  finishingSetup: boolean;
  setFinishingSetup: React.Dispatch<React.SetStateAction<boolean>>;
  setupModeFor: SetupFocus | null;
  setSetupModeFor: React.Dispatch<React.SetStateAction<SetupFocus | null>>;
  onKeepTalking: () => void;
  onOrganizeByHand: () => void;
  onRefreshSetup: () => Promise<void>;
  onFinishSetup: (deleteConversation?: boolean) => Promise<void>;
  onRequestFinishSetup: () => void;
  onStartSetup: (mode: SetupMode, focus?: SetupFocus) => Promise<void>;
};

export function AppDialogs({
  boot,
  today,
  busy,
  error,
  setError,
  setToast,
  tasks,
  schedules,
  notices,
  projects,
  organization,
  noteRevision,
  mutate,
  load,
  openTaskCard,
  openNote,
  openNoteTask,
  openNoteConversation,
  openRemoteaRun,
  onRemoteaSetup,
  remoteaStart,
  remoteaSwarm,
  closeRemoteaStart,
  closeRemoteaSwarm,
  openRemoteaStart,
  selected,
  setSelected,
  calendarDetail,
  setCalendarDetail,
  googleEvent,
  setGoogleEvent,
  noteEditor,
  setNoteEditor,
  bulkEditor,
  setBulkEditor,
  setSelectedTaskIds,
  setSelectingTasks,
  scheduleEditor,
  setScheduleEditor,
  reminder,
  setReminder,
  editingMemory,
  setEditingMemory,
  setMemoryRevision,
  onGoogleSettings,
  setupSession,
  setSetupSession,
  treeReview,
  setTreeReview,
  memoryReview,
  setMemoryReview,
  finishingSetup,
  setFinishingSetup,
  setupModeFor,
  setSetupModeFor,
  onKeepTalking,
  onOrganizeByHand,
  onRefreshSetup,
  onFinishSetup,
  onRequestFinishSetup,
  onStartSetup,
}: Props) {
  return (
    <>
      {treeReview && (
        <SetupTreeReview
          key={treeReview.id}
          proposal={treeReview}
          rerun={!!setupSession?.notes?.rerun}
          onClose={() => setTreeReview(null)}
          onKeepTalking={() => {
            setTreeReview(null);
            onKeepTalking();
          }}
          onByHand={() => {
            setTreeReview(null);
            onOrganizeByHand();
          }}
          onApplied={(result) => {
            setTreeReview(null);
            void load().catch(() => {});
            void onRefreshSetup().catch(() => {});
            if (setupSession?.memory_candidates?.length) setMemoryReview(true);
            else onRequestFinishSetup();
            setToast(
              result.created_count === 1
                ? "Created 1 record."
                : "Created " + result.created_count + " records.",
            );
          }}
        />
      )}
      {memoryReview && setupSession?.memory_candidates?.length ? (
        <SetupMemoryReview
          candidates={setupSession.memory_candidates}
          knownCount={setupSession.known_memory_count ?? 0}
          onClose={() => setMemoryReview(false)}
          onKeepTalking={() => {
            setMemoryReview(false);
            onKeepTalking();
          }}
          onSaved={(result) => {
            setMemoryReview(false);
            setSetupSession(result);
            setMemoryRevision((v) => v + 1);
            const count = result.saved_ids.length;
            setToast(
              count === 1
                ? "Dani will keep 1 thing in mind."
                : "Dani will keep " + count + " things in mind.",
            );
            onRequestFinishSetup();
          }}
        />
      ) : null}
      {finishingSetup && (
        <SetupFinishDialog
          onClose={() => setFinishingSetup(false)}
          onFinish={onFinishSetup}
        />
      )}
      {setupModeFor && (
        <SetupModeDialog
          title={
            setupModeFor === "about_you"
              ? "Update About you with Dani"
              : "Update with Dani"
          }
          voiceAvailable={!!boot.capabilities.voice}
          onClose={() => setSetupModeFor(null)}
          onStart={async (mode) => {
            await onStartSetup(mode, setupModeFor);
            setSetupModeFor(null);
          }}
        />
      )}
      {remoteaStart && (
        <Suspense fallback={null}>
          <RunTaskDialog
            taskId={remoteaStart}
            onClose={closeRemoteaStart}
            onStarted={(id) => {
              closeRemoteaStart();
              openRemoteaRun(id);
            }}
            onSetup={onRemoteaSetup}
          />
        </Suspense>
      )}
      {remoteaSwarm && (
        <Suspense fallback={null}>
          <SwarmDialog
            taskId={remoteaSwarm}
            onClose={closeRemoteaSwarm}
            onOpenRun={openRemoteaRun}
            onRunProject={() => {
              const id = remoteaSwarm;
              closeRemoteaSwarm();
              openRemoteaStart(id);
            }}
          />
        </Suspense>
      )}
      {editingMemory && (
        <MemoryEditor
          key={editingMemory.id}
          memory={editingMemory}
          busy={busy}
          mutate={mutate}
          onClose={() => setEditingMemory(null)}
        />
      )}
      {selected && (
        <TaskDialog
          organization={organization}
          timezone={boot.preferences.timezone}
          error={error}
          projects={projects}
          tasks={tasks}
          reminders={schedules.filter((s) => s.task_id === selected.id)}
          onReminder={(schedule) => {
            setSelected(null);
            setScheduleEditor({ schedule });
          }}
          onAddReminder={() => {
            setScheduleEditor({ schedule: null, task: selected });
            setSelected(null);
          }}
          linkedNotes={
            selected.id !== "new" ? (
              <>
                <Suspense fallback={null}>
                  <LinearTask
                    task={selected}
                    mutate={mutate}
                    onChanged={() => {
                      setSelected(null);
                      void load();
                    }}
                  />
                </Suspense>
                {!selected.is_template && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      setGoogleEvent({
                        id: "new",
                        entity_id: "new",
                        kind: "block",
                        title: "Work block",
                        date: selected.due_date ?? today,
                        at: null,
                        status: "active",
                        project_id: selected.project_id,
                        task_id: selected.id,
                        revision: 1,
                        projected: false,
                        notification_id: null,
                      });
                      setSelected(null);
                    }}
                  >
                    Reserve time for this task
                  </button>
                )}
                <TaskNotes
                  taskId={selected.id}
                  revision={noteRevision}
                  onOpen={(id) => void openNote(id)}
                  onNew={() => {
                    setNoteEditor(blankNote(selected));
                    setSelected(null);
                    setError("");
                  }}
                />
              </>
            ) : null
          }
          task={selected}
          busy={busy}
          onClose={() => setSelected(null)}
          onSave={async (args) => {
            const values = { ...(args as Record<string, unknown>) };
            if (selected.id === "new") {
              delete values.task_id;
              delete values.expected_revision;
            }
            const result = await mutate<Task>(
              selected.id === "new" ? "task.create" : "task.update",
              values,
              "Task saved",
            );
            if (result) {
              setSelected(null);
              if (selected.id === "new") openTaskCard(result);
            }
            return result;
          }}
          onArchive={async () => {
            const result = await mutate(
              "task.update",
              {
                task_id: selected.id,
                expected_revision: selected.revision,
                archived: true,
              },
              "Task archived",
            );
            if (result) setSelected(null);
          }}
        />
      )}
      {calendarDetail?.kind === "task" && (
        <TaskDetails
          key={calendarDetail.entity_id}
          id={calendarDetail.entity_id}
          canEdit={boot.workspace?.role !== "viewer"}
          remotea={!!boot.preferences.remotea_enabled}
          onOpenRun={(run) => {
            setCalendarDetail(null);
            openRemoteaRun(run);
          }}
          organization={organization}
          mutate={mutate}
          onClose={() => setCalendarDetail(null)}
          onTask={openTaskCard}
        />
      )}
      {calendarDetail && calendarDetail.kind !== "task" && (
        <Suspense fallback={null}>
          <CalendarDetails
            key={calendarDetail.id}
            event={calendarDetail}
            allTasks={tasks}
            allSchedules={schedules}
            organization={organization}
            zone={boot.preferences.timezone}
            onClose={() => setCalendarDetail(null)}
            onTask={(task) => {
              setCalendarDetail(null);
              openTaskCard(task);
            }}
            onNote={(id) => {
              setCalendarDetail(null);
              void openNote(id);
            }}
            onComplete={async (task) =>
              mutate(
                "task.update",
                {
                  task_id: task.id,
                  expected_revision: task.revision,
                  status: task.status === "completed" ? "open" : "completed",
                },
                task.status === "completed" ? "Task reopened" : "Task completed",
              )
            }
            onEdit={(entry, task, schedule) => {
              setCalendarDetail(null);
              if (entry.kind === "event" || entry.kind === "block")
                setGoogleEvent(entry);
              else if (entry.kind === "task" && task) openTaskCard(task);
              else if (schedule) setScheduleEditor({ schedule });
            }}
          />
        </Suspense>
      )}
      {googleEvent && googleEvent.kind !== "google" && (
        <Suspense fallback={null}>
          <PlanningDialog
            key={googleEvent.entity_id}
            event={googleEvent}
            tasks={tasks}
            timezone={boot.preferences.timezone}
            mutate={mutate}
            onClose={() => setGoogleEvent(null)}
            onSaved={() => {
              setGoogleEvent(null);
              void load();
            }}
          />
        </Suspense>
      )}
      {googleEvent && googleEvent.kind === "google" && (
        <Suspense fallback={null}>
          <GoogleEventDialog
            key={
              googleEvent.entity_id +
              ":" +
              (googleEvent.occurrence_start ?? googleEvent.date)
            }
            event={googleEvent}
            timezone={boot.preferences.timezone}
            mutate={mutate}
            onSettings={onGoogleSettings}
            onSaved={(keepOpen) => {
              if (!keepOpen) setGoogleEvent(null);
              setToast("Google Calendar updated");
              void load();
            }}
            onClose={() => {
              setGoogleEvent(null);
              setError("");
            }}
          />
        </Suspense>
      )}
      {noteEditor && (
        <NoteEditor
          readOnly={boot.workspace?.role === "viewer"}
          organization={organization}
          onOpenNote={(id) => {
            void openNote(id);
          }}
          key={
            noteEditor.id +
            ":" +
            noteEditor.revision +
            ":" +
            noteEditor.tasks.map((t) => t.id).join(",")
          }
          note={noteEditor}
          projects={projects}
          tasks={tasks}
          busy={busy}
          error={error}
          mutate={mutate}
          onSaved={setNoteEditor}
          onClose={() => {
            setNoteEditor(null);
            setError("");
          }}
          onTask={(id) => void openNoteTask(id)}
          onConversation={(id) => void openNoteConversation(id)}
        />
      )}
      {bulkEditor && (
        <BulkTaskDialog
          hideProject
          tasks={bulkEditor}
          projects={projects}
          busy={busy}
          error={error}
          onClose={() => {
            setBulkEditor(null);
            setError("");
          }}
          onSave={async (items) => {
            const result = await mutate(
              "task.batch",
              { items },
              "Tasks updated",
            );
            if (result) {
              setBulkEditor(null);
              setSelectedTaskIds([]);
              setSelectingTasks(false);
            }
            return result;
          }}
        />
      )}
      {scheduleEditor && (
        <ScheduleDialog
          key={
            scheduleEditor.schedule
              ? scheduleEditor.schedule.id +
                ":" +
                scheduleEditor.schedule.revision
              : "new-reminder"
          }
          error={error}
          schedule={scheduleEditor.schedule}
          initialDate={scheduleEditor.date}
          linkedTask={scheduleEditor.task}
          zone={boot.preferences.timezone}
          tasks={tasks}
          projects={projects}
          notices={notices}
          busy={busy}
          onClose={() => setScheduleEditor(null)}
          mutate={mutate}
        />
      )}
      {reminder && (
        <ReminderDialog
          zone={boot.preferences.timezone}
          busy={busy}
          onClose={() => setReminder(false)}
          onSave={async (args) => {
            const result = await mutate(
              "schedule.create",
              args,
              "Reminder saved",
            );
            if (result) setReminder(false);
          }}
        />
      )}
    </>
  );
}
