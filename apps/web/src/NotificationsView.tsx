import { Bell, Check } from "lucide-react";
import { timeLabel } from "./components";
import { NoticeSnooze } from "./NoticeSnooze";
import { noticeDestination, noticeStatus, openNotice } from "./notice-target";
import type { Notice, Task, View } from "./types";

type Props = {
  pendingNotices: Notice[];
  query: string;
  timezone: string;
  tasks: Task[];
  onEnablePush: () => Promise<void>;
  onOpenRun: (run: string | null) => void;
  onOpenMeeting: (source: string | null) => void;
  onOpenActivity: () => void;
  onView: (view: View) => void;
  onOpenTaskCard: (task: Task) => void;
  onOpenNoteTask: (id: string) => Promise<void>;
  mutate: (tool: string, args: unknown, success: string) => Promise<unknown>;
};

export function NotificationsView({
  pendingNotices,
  query,
  timezone,
  tasks,
  onEnablePush,
  onOpenRun,
  onOpenMeeting,
  onOpenActivity,
  onView,
  onOpenTaskCard,
  onOpenNoteTask,
  mutate,
}: Props) {
  return (
    <div className="notice-page">
      <div className="notice-page-head">
        <h2>
          Notifications<span>{pendingNotices.length}</span>
        </h2>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => void onEnablePush()}
        >
          <Bell size={15} />
          Enable notifications
        </button>
      </div>
      {!!pendingNotices.length && (
        <div className="notice-list">
          {pendingNotices
            .filter((n) =>
              JSON.stringify(n).toLowerCase().includes(query.toLowerCase()),
            )
            .map((n) => (
              <article
                className={"notice " + (!n.read_at ? "unread" : "")}
                key={n.id}
              >
                <span className="notice-icon" aria-hidden="true">
                  <Bell size={17} />
                </span>
                <div className="notice-text">
                  <strong className="notice-title">{n.title}</strong>
                  {n.body && <p className="notice-body">{n.body}</p>}
                  {(() => {
                    const status = noticeStatus(n, (iso) =>
                      timeLabel(iso, timezone),
                    );
                    return (
                      (status.priority || status.state) && (
                        <small className="notice-state">
                          {status.priority && (
                            <span className="notice-priority">
                              {status.priority}
                            </span>
                          )}
                          {status.priority && status.state && " · "}
                          {status.state}
                        </small>
                      )
                    );
                  })()}
                </div>
                <time className="notice-time" dateTime={n.scheduled_at}>
                  {timeLabel(n.scheduled_at, timezone)}
                </time>
                <div className="notice-actions">
                  <button
                    className="notice-primary"
                    onClick={() => {
                      openNotice(noticeDestination(n), {
                        run: onOpenRun,
                        meetings: onOpenMeeting,
                        activity: onOpenActivity,
                        today: () => onView("today"),
                        needs: () => onView("needs"),
                        task: (id) => {
                          const task = tasks.find((t) => t.id === id);
                          if (task) onOpenTaskCard(task);
                          else void onOpenNoteTask(id);
                        },
                      });
                      void mutate(
                        "notification.read",
                        { notification_id: n.id },
                        "",
                      );
                    }}
                  >
                    Open
                  </button>
                  {n.task_id &&
                    ["reminder", "deadline"].includes(n.category ?? "reminder") && (
                      <button
                        onClick={() =>
                          void mutate(
                            "notification.complete",
                            { notification_id: n.id },
                            "Reminder completed",
                          )
                        }
                      >
                        <Check size={14} />
                        Complete
                      </button>
                    )}
                  <NoticeSnooze
                    onSnooze={(args) =>
                      mutate(
                        "notification.snooze",
                        { notification_id: n.id, ...args },
                        "Notification snoozed",
                      )
                    }
                  />
                  <button
                    onClick={() =>
                      void mutate(
                        "notification.dismiss",
                        { notification_id: n.id },
                        "Dismissed",
                      )
                    }
                  >
                    Dismiss
                  </button>
                </div>
              </article>
            ))}
        </div>
      )}
      {!pendingNotices.length && (
        <div className="notice-empty">
          <strong>You're all caught up.</strong>
          <p>Reminders appear here when they are due.</p>
        </div>
      )}
    </div>
  );
}
