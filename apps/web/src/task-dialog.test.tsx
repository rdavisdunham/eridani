// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));
vi.mock("./Remotea", () => ({
  RunTask: () => null,
}));
vi.mock("./Linear", () => ({
  LinearTask: () => null,
  LinearSettings: () => null,
}));

import { api } from "./api";
import { TaskDialog, dayInZone } from "./components";
import { ConnectionsSettings } from "./ConnectionsSettings";
import { EditorProvider, useEditorBridge } from "./editor-control";
import { NotificationPreferences, SchedulingPreferences } from "./PlannerPreferences";
import { RecordCard } from "./RecordCard";
import { TaskDetails } from "./TaskDetails";
import { TaskCardHostContext, type TaskCardHost } from "./task-card-host";
import { emptyOrganization } from "./productivity";
import type { CustomRecord, Schema } from "./structure-types";
import type { Task } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(api).mockImplementation(() => new Promise(() => {}));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

const baseTask: Task = {
  id: "task-1",
  title: "Review PR",
  notes: "",
  status: "open",
  priority: 0,
  project: null,
  project_id: null,
  parent_task_id: null,
  assignee: "owner",
  work_type: "",
  tags: [],
  due_date: null,
  due_time: null,
  due_timezone: null,
  revision: 1,
  created_at: "2026-10-30T00:00:00Z",
  updated_at: "2026-10-30T00:00:00Z",
  completed_at: null,
  archived: false,
  occurrence_id: null,
};

describe("TaskDialog due_time validation", () => {
  it("accepts valid HH:MM, HH:MM:SS, and empty due_time values and rejects invalid ones", async () => {
    let bridge!: ReturnType<typeof useEditorBridge>;
    function BridgeProbe() {
      bridge = useEditorBridge();
      return null;
    }

    await act(async () => {
      root.render(
        <EditorProvider>
          <BridgeProbe />
          <TaskDialog
            timezone="America/Chicago"
            projects={[]}
            tasks={[baseTask]}
            reminders={[]}
            onReminder={() => {}}
            onAddReminder={() => {}}
            task={baseTask}
            busy={false}
            onClose={() => {}}
            onSave={async () => ({})}
            onArchive={async () => {}}
          />
        </EditorProvider>,
      );
    });

    for (const valid of ["14:30", "14:30:00", ""]) {
      await act(async () => {
        const res = await bridge.act({ operation: "patch", changes: { due_time: valid } });
        expect(res).toMatchObject({ outcome: "draft_updated" });
      });
    }

    for (const invalid of ["2:30", "14:3", "14:30:00:00", "noon", "\\d{2}:\\d{2}"]) {
      await expect(
        bridge.act({ operation: "patch", changes: { due_time: invalid } }),
      ).rejects.toThrow(/due_time/);
    }
  });
});

describe("RecordCard timezone", () => {
  const schema = {
    revision: 1,
    relationships: [],
    understandings: [],
    types: [
      {
        id: "task",
        name: "Task",
        plural: "Tasks",
        description: "",
        capabilities: ["work"],
        parent_types: [],
        archived: false,
        statuses: [{ id: "open", name: "Open", meaning: "open" }],
        fields: [
          {
            id: "due",
            name: "Due date",
            description: "",
            kind: "date",
            options: [],
            target_types: [],
            multiple: false,
            inherit: false,
            visible: true,
            archived: false,
            binding: "due_date",
          },
        ],
      },
    ],
  } as unknown as Schema;

  const record: CustomRecord = {
    id: "rec-1",
    revision: 1,
    schema_revision: 1,
    type_id: "task",
    type_name: "Task",
    title: "Check zone",
    body: "",
    values: {},
    inherited: {},
    parent_id: null,
    status_id: "open",
    archived: false,
    task_id: null,
    note_id: null,
    capabilities: ["work"],
    home: [],
    links: [],
    local_notes: "",
  };

  it("uses TaskCardHost timezone when provided and falls back to browser zone when unset", async () => {
    const baseHost: TaskCardHost = {
      tasks: [],
      schedules: [],
      openNote: () => {},
      newNote: () => {},
      reminder: () => {},
      reserveTime: () => {},
    };

    for (const tz of ["Pacific/Kiritimati", "Pacific/Niue", undefined] as const) {
      await act(async () => {
        root.render(
          <TaskCardHostContext.Provider value={tz ? { ...baseHost, timezone: tz } : baseHost}>
            <RecordCard
              schema={schema}
              initial={record}
              choices={[]}
              canEdit
              onClose={() => {}}
              onChanged={async () => {}}
            />
          </TaskCardHostContext.Provider>,
        );
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Change Due date"]')!.click();
      });
      const expectedToday = dayInZone(tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
      const currentCell = document.querySelector<HTMLButtonElement>('[aria-current="date"]');
      expect(currentCell?.dataset.day).toBe(expectedToday);
      // Close popover before next render
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Change Due date"]')!.click();
      });
    }
  });
});

describe("ConnectionsSettings tab visiting", () => {
  it("tracks visited tabs via effect without mutating state during render", async () => {
    const panels = {
      agents: <p>agents panel</p>,
      linear: <p>linear panel</p>,
      google: <p>google panel</p>,
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      root.render(<ConnectionsSettings tab="agents" onTab={() => {}} panels={panels} />);
    });
    expect(container.querySelectorAll(".connection-tab-body")).toHaveLength(1);

    await act(async () => {
      root.render(<ConnectionsSettings tab="linear" onTab={() => {}} panels={panels} />);
    });
    expect(container.querySelectorAll(".connection-tab-body")).toHaveLength(2);
    expect(container.querySelector('[data-connection="agents"]')?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector('[data-connection="linear"]')?.hasAttribute("hidden")).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("Guarded useEffect api() calls", () => {
  it("does not raise unhandled rejections or post-unmount updates on unmount/failure", async () => {
    let rejectTask!: (err: Error) => void;
    let rejectBootstrap!: (err: Error) => void;
    vi.mocked(api).mockImplementation((path: string) => {
      if (path.startsWith("/structure/by-core/task/")) {
        return new Promise((_, reject) => {
          rejectTask = reject;
        });
      }
      if (path === "/bootstrap") {
        return new Promise((_, reject) => {
          rejectBootstrap = reject;
        });
      }
      return new Promise(() => {});
    });

    await act(async () => {
      root.render(
        <>
          <TaskDetails
            id={baseTask.id}
            canEdit
            organization={emptyOrganization}
            tasks={[baseTask]}
            schedules={[]}
            zone="America/Chicago"
            mutate={async () => undefined}
            onClose={() => {}}
            onTask={() => {}}
            onNote={() => {}}
            onNewNote={() => {}}
            onReminder={() => {}}
            onBlock={() => {}}
          />
          <SchedulingPreferences />
          <NotificationPreferences />
        </>,
      );
    });

    await act(async () => root.unmount());
    rejectTask(new Error("aborted"));
    rejectBootstrap(new Error("aborted"));
    await Promise.resolve();
    await Promise.resolve();
  });
});
