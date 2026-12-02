import { useEffect, useState } from "react";
import { api, post } from "./api";
import { MemoryCapture } from "./components";
import { AboutYouSummary, MemoryRow, MemoryStatus } from "./MemoryActions";
import { MemoryReviewCard } from "./MemoryReviewCard";
import type { SetupFocus } from "./setup-model";
import type { AboutYou, Bootstrap, Memory, MemoryMaintenance, MemoryReview } from "./types";

type LearningStatus = {
  enabled: boolean;
  pending: number;
  retrying: number;
  deferred: number;
  queued?: number;
  active?: number;
  failed?: number;
  retry_waiting?: number;
};

type Props = {
  boot: Bootstrap;
  query: string;
  busy: boolean;
  memories: Memory[];
  setMemories: React.Dispatch<React.SetStateAction<Memory[]>>;
  memoryRevision: number;
  setMemoryRevision: React.Dispatch<React.SetStateAction<number>>;
  mutate: (tool: string, args: unknown, success: string) => Promise<unknown>;
  setToast: (message: string) => void;
  setError: (message: string) => void;
  onEditMemory: (memory: Memory) => void;
  onSetupAboutYou: (focus: SetupFocus) => void;
  onOpenConversation: (id: string) => Promise<void>;
};

export function MemoryView({
  boot,
  query,
  busy,
  memories,
  setMemories,
  memoryRevision,
  setMemoryRevision,
  mutate,
  setToast,
  setError,
  onEditMemory,
  onSetupAboutYou,
  onOpenConversation,
}: Props) {
  const [memoryReviews, setMemoryReviews] = useState<MemoryReview[]>([]);
  const [maintenance, setMaintenance] = useState<MemoryMaintenance | null>(null);
  const [aboutYou, setAboutYou] = useState<AboutYou | null>(null);
  const [memoryStatus, setMemoryStatus] = useState<LearningStatus>({
    enabled: true,
    pending: 0,
    retrying: 0,
    deferred: 0,
  });

  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      api<{
        items: Memory[];
        reviews: MemoryReview[];
        maintenance: MemoryMaintenance;
        about?: AboutYou;
        learning: LearningStatus;
      }>("/memory?q=" + encodeURIComponent(query))
        .then((data) => {
          if (current) {
            setMemories(data.items);
            setMemoryReviews(data.reviews ?? []);
            setMaintenance(data.maintenance);
            setAboutYou(data.about ?? null);
            if (data.learning) setMemoryStatus(data.learning);
          }
        })
        .catch((e) => {
          if (current) setError(e.message);
        });
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, memoryRevision]);

  // While About you is being rewritten, check back until the new summary lands.
  useEffect(() => {
    if (!aboutYou?.refreshing) return;
    const timer = setTimeout(() => setMemoryRevision((v) => v + 1), 5000);
    return () => clearTimeout(timer);
  }, [aboutYou?.refreshing, memoryRevision]);

  return (
    <div className="memory-page">
      <MemoryStatus
        status={memoryStatus}
        worker={!!boot.capabilities.worker}
        reviews={memoryReviews.length}
        maintenance={maintenance}
        timezone={boot.preferences.timezone}
        busy={busy}
        onRetry={async () => {
          const result = await post<{ queued: number }>("/memory/retry");
          setToast(
            result.queued
              ? "Memory learning queued again"
              : "Learning is already retrying",
          );
          setMemoryRevision((v) => v + 1);
        }}
        onReview={async () => {
          try {
            await post("/memory/review");
            setToast("Memory review queued");
            setMemoryRevision((v) => v + 1);
          } catch (e) {
            setError((e as Error).message);
          }
        }}
      />
      {aboutYou && !query && (
        <AboutYouSummary
          about={aboutYou}
          onUpdate={
            !boot.workspace?.id && aboutYou.enabled
              ? () => onSetupAboutYou("about_you")
              : undefined
          }
          onUnpin={(id) =>
            mutate("memory.unpin", { memory_id: id }, "Unpinned from About you")
          }
          onRefresh={async () => {
            try {
              await post("/memory/about/refresh");
              setToast("About you is being rewritten");
              setMemoryRevision((v) => v + 1);
            } catch (e) {
              setError((e as Error).message);
              throw e;
            }
          }}
        />
      )}
      {memoryReviews.map((review) => (
        <MemoryReviewCard
          key={review.id}
          review={review}
          busy={busy}
          onResolve={(action, content) =>
            mutate(
              "memory.resolve",
              {
                review_id: review.id,
                expected_revision: review.revision,
                action,
                ...(content ? { content } : {}),
              },
              action === "merge"
                ? "Memory corrected"
                : action === "distinct"
                  ? "Kept as separate facts"
                  : "Dani can ask next week",
            )
          }
        />
      ))}
      <MemoryCapture
        busy={busy}
        onCapture={(content) =>
          mutate(
            "memory.capture",
            { content },
            "Memory saved with its source",
          )
        }
      />
      <section className="memory-section" aria-labelledby="memory-remembered">
        <div className="memory-section-head">
          <h2 id="memory-remembered">Remembered</h2>
          <span className="panel-count">{memories.length}</span>
          <span className="memory-section-sub">
            Personal facts and preferences
          </span>
        </div>
        {memories.length > 0 && (
          <div className="row-list memory-list">
            {memories.map((m) => (
              <MemoryRow
                key={m.id}
                memory={m}
                onCorrect={() => onEditMemory(m)}
                onForget={(delete_source) =>
                  mutate(
                    "memory.forget",
                    { memory_id: m.id, delete_source },
                    delete_source
                      ? "Memory and its stored source deleted"
                      : "Memory forgotten",
                  )
                }
                onWrong={() =>
                  mutate(
                    "memory.forget",
                    { memory_id: m.id, wrong: true },
                    "Removed. Dani won't learn this again",
                  )
                }
                onOpenConversation={(id) => void onOpenConversation(id)}
                onPin={(core) =>
                  mutate(
                    core ? "memory.pin" : "memory.unpin",
                    { memory_id: m.id },
                    core ? "Pinned to About you" : "Unpinned from About you",
                  )
                }
              />
            ))}
          </div>
        )}
        {!memories.length && (
          <div className="empty">
            <p>
              {query
                ? "No memories match this search."
                : "Nothing remembered yet. Tell Dani something above, or let it learn from saved conversations."}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
