import { useEffect } from "react";
import { ArrowUp, MessageCircle, Mic, Plus, Settings2, Shield, Square, VolumeX, X } from "lucide-react";
import { WorkCard, type ActionChange, type WorkItem } from "./Activity";
import type { ChatEntry } from "./chat-timeline";
import { PendingControls } from "./PendingControls";
import { ReviewInvitation } from "./Questions";
import { PendingReplies } from "./ReplyPreview";
import { SetupConversation } from "./SetupConversation";
import type { SetupSession } from "./setup-model";
import type { Bootstrap, View } from "./types";
import { voiceLabel } from "./useVoiceSession";
import { useDialogFocus } from "./ux";
import type { Voice } from "./voice";
import type { VoiceState } from "./voice";
import type { ForegroundVoiceState } from "./voice-coordinator";
import { VoiceDrafts } from "./VoiceDrafts";

type Props = {
  boot: Bootstrap;
  mobile: boolean;
  companion: boolean;
  setCompanion: (open: boolean) => void;
  thinking: boolean;
  voiceState: VoiceState | null;
  voiceLive: boolean;
  voice: React.MutableRefObject<Voice | null>;
  wakeRuntime: ForegroundVoiceState;
  historyOff: boolean;
  inSetup: boolean;
  setupSession: SetupSession | null;
  activeConversation: string | null;
  chatText: string;
  setChatText: (text: string) => void;
  chatInput: React.RefObject<HTMLTextAreaElement | null>;
  chatPinned: React.MutableRefObject<boolean>;
  messageEnd: React.RefObject<HTMLDivElement | null>;
  chatEntries: ChatEntry[];
  hasMessages: boolean;
  hasAssistantMessage: boolean;
  pendingReplies: string[];
  replyStreams: Record<string, string>;
  activeWork: number;
  workItems: WorkItem[];
  onRefreshWork: () => Promise<void>;
  onOpenWorkRecord: (action: ActionChange) => Promise<void>;
  onNewChat: () => Promise<void>;
  onSendChat: (e?: React.FormEvent) => Promise<boolean>;
  onStartVoice: () => Promise<void>;
  onSwitchSetupToVoice: () => Promise<void>;
  onProposeSetup: () => Promise<void>;
  onOpenTreeReview: (proposalId: string) => Promise<void>;
  onOpenMemoryReview: () => void;
  onRequestFinishSetup: () => void;
  onVoiceSettings: () => void;
  onMorePending: () => void;
  onOpenQuestions: () => void;
  setError: (message: string) => void;
};

export function CompanionPanel({
  boot,
  mobile,
  companion,
  setCompanion,
  thinking,
  voiceState,
  voiceLive,
  voice,
  wakeRuntime,
  historyOff,
  inSetup,
  setupSession,
  activeConversation,
  chatText,
  setChatText,
  chatInput,
  chatPinned,
  messageEnd,
  chatEntries,
  hasMessages,
  hasAssistantMessage,
  pendingReplies,
  replyStreams,
  activeWork,
  workItems,
  onRefreshWork,
  onOpenWorkRecord,
  onNewChat,
  onSendChat,
  onStartVoice,
  onSwitchSetupToVoice,
  onProposeSetup,
  onOpenTreeReview,
  onOpenMemoryReview,
  onRequestFinishSetup,
  onVoiceSettings,
  onMorePending,
  onOpenQuestions,
  setError,
}: Props) {
  return (
    <aside
      id="eri-conversation"
      tabIndex={-1}
      className={
        "companion " +
        (companion ? "visible " : "") +
        (voiceState && !voiceState.closed ? "voice-mode" : "")
      }
      aria-label="Dani conversation"
      role={mobile && companion ? "dialog" : undefined}
      aria-modal={mobile && companion ? true : undefined}
    >
      {mobile && companion && <MobileChatFocus />}
      <div className="companion-header">
        <button
          className="text-button new-chat"
          disabled={
            thinking ||
            (!!voiceState &&
              ["connecting", "closing"].includes(voiceState.state))
          }
          onClick={() => void onNewChat()}
        >
          <Plus size={16} />
          New chat
        </button>
        <div className="grow" />
        <button
          className="icon-button"
          aria-label="Voice settings"
          title="Voice settings"
          onClick={onVoiceSettings}
        >
          <Settings2 size={16} />
        </button>
        {mobile && (
          <button
            className="text-button return-to-work"
            onClick={() => setCompanion(false)}
          >
            Back to work
          </button>
        )}
        <button
          className="icon-button close-companion"
          aria-label="Close conversation"
          onClick={() => setCompanion(false)}
        >
          <X size={18} />
        </button>
      </div>
      {historyOff && !inSetup && (
        <div className="history-note">
          <Shield size={13} />
          Conversation history is off. Tasks still save.
        </div>
      )}
      {inSetup && setupSession && (
        <SetupConversation
          session={setupSession}
          voiceActive={voiceLive}
          voiceAvailable={!!boot.capabilities.voice}
          busy={thinking || voiceState?.state === "closing"}
          onSwitchToVoice={() => void onSwitchSetupToVoice()}
          onPropose={setupSession.can_propose ? () => void onProposeSetup() : undefined}
          onReview={
            setupSession.status === "reviewing" && setupSession.tree_proposal_id
              ? () => void onOpenTreeReview(setupSession.tree_proposal_id!)
              : undefined
          }
          onReviewMemories={
            setupSession.status === "reviewing" && setupSession.memory_candidates?.length
              ? onOpenMemoryReview
              : undefined
          }
          onFinish={
            setupSession.status === "reviewing" ? onRequestFinishSetup : undefined
          }
        />
      )}
      <div
        className="messages"
        onScroll={(event) => {
          const el = event.currentTarget;
          chatPinned.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {!hasMessages && (
          <div className="conversation-empty">
            <span className="eri-orb conversation-orb" aria-hidden="true" />
            <p>What can I help with?</p>
          </div>
        )}
        {chatEntries.map((entry) => {
          if (entry.kind === "work") {
            return (
              <WorkCard
                key={"work:" + entry.work.id}
                item={entry.work}
                compact
                onRefresh={onRefreshWork}
                onOpen={onOpenWorkRecord}
              />
            );
          }
          const m = entry.message;
          return (
            <div
              className={"message " + m.role}
              key={m.id}
              data-message-id={m.id}
              data-native-id={m.native_id ?? m.id}
            >
              <span className="message-label">
                {m.role === "assistant" ? (
                  <>
                    <span className="eri-orb" aria-hidden="true" />
                    Dani
                  </>
                ) : (
                  "You"
                )}
              </span>
              <p>{m.content || (m.pending ? "Listening…" : "")}</p>
              {m.pending && (
                <span className="transcript-status">
                  {m.role === "user" ? "Transcribing…" : "Speaking…"}
                </span>
              )}
            </div>
          );
        })}
        <PendingReplies ids={pendingReplies} streams={replyStreams} sending={thinking} />
        {!boot.workspace?.id && (
          <ReviewInvitation
            enabled={
              companion &&
              !thinking &&
              !activeWork &&
              !workItems.some((i) => i.status === "needs_input") &&
              (!voiceState || voiceState.closed) &&
              hasAssistantMessage
            }
            conversation={activeConversation}
            onOpen={onOpenQuestions}
          />
        )}
        <VoiceDrafts key={(boot.account_id ?? "") + ":" + (boot.workspace?.id ?? "personal")} />
        <div ref={messageEnd} />
      </div>
      {voiceState && !voiceState.closed && (
        <div className="voice-panel">
          <span className="status-dot" />
          <span>
            {voiceState.idle_seconds !== null &&
            voiceState.idle_seconds !== undefined &&
            voiceState.idle_seconds <= 5
              ? "Voice ends in " + voiceState.idle_seconds + "s"
              : voiceState.notice || voiceLabel(voiceState.state)}
          </span>
          <button
            className="icon-button"
            aria-label="Stop speaking"
            onClick={() => {
              void voice.current
                ?.interrupt()
                .catch((e) => setError(e.message));
            }}
          >
            <VolumeX size={17} />
          </button>
          {companion && voiceState.needs_audio && (
            <button type="button" onClick={() => void voice.current?.resumeAudio()}>
              Enable audio
            </button>
          )}
        </div>
      )}
      {voiceState?.error && <p className="voice-error">{voiceState.error}</p>}
      <PendingControls compact onMore={onMorePending} />
      <form className="chat-compose" onSubmit={onSendChat}>
        <textarea
          ref={chatInput}
          value={chatText}
          onChange={(e) => setChatText(e.target.value)}
          placeholder={
            !boot.capabilities.chat
              ? "Chat needs a configured API key"
              : inSetup
                ? "Type your answer…"
                : "Ask Dani anything…"
          }
          aria-label="Message Dani"
          rows={2}
          disabled={!!voiceState && !voiceState.closed}
          maxLength={12000}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void onSendChat();
            }
          }}
        />
        <div>
          <button
            type="button"
            className={"voice-button " + (voice.current ? "recording" : "")}
            disabled={
              !boot.capabilities.voice ||
              (thinking && !voice.current) ||
              voiceState?.state === "closing"
            }
            onClick={() =>
              void (inSetup && !voice.current
                ? onSwitchSetupToVoice()
                : onStartVoice())
            }
            title={
              boot.capabilities.voice
                ? "Start voice"
                : "Voice is unavailable. Check Settings."
            }
          >
            {voice.current || wakeRuntime === "connecting_voice" ? (
              <Square size={15} />
            ) : (
              <Mic size={17} />
            )}
            <span>
              {voice.current || wakeRuntime === "connecting_voice"
                ? "End voice"
                : "Talk to Dani"}
            </span>
          </button>
          <button
            className="send-button"
            type="submit"
            aria-label="Send message"
            disabled={
              !chatText.trim() ||
              thinking ||
              (!!voiceState && !voiceState.closed) ||
              !boot.capabilities.chat
            }
          >
            <ArrowUp size={18} />
          </button>
        </div>
      </form>

      {!boot.capabilities.voice && (
        <p className="chat-footnote">
          Voice is unavailable.{" "}
          {boot.capabilities.chat
            ? "You can send a text request."
            : "The task model also needs to be configured."}
        </p>
      )}
      <p className="chat-footnote">
        {historyOff
          ? inSetup
            ? "This setup conversation is kept until you delete it."
            : "This conversation won’t be retained."
          : "Conversation history is on."}{" "}
        Cloud models process what you send.
      </p>
    </aside>
  );
}

export function VoiceDock({
  voiceState,
  voice,
  onOpenCompanion,
  onToggleVoice,
  setError,
}: {
  voiceState: VoiceState;
  voice: React.MutableRefObject<Voice | null>;
  onOpenCompanion: () => void;
  onToggleVoice: () => void;
  setError: (message: string) => void;
}) {
  return (
    <div className="voice-dock" aria-label="Active voice controls">
      <button className="text-button" onClick={onOpenCompanion}>
        <MessageCircle size={17} />
        {voiceState.idle_seconds !== null &&
        voiceState.idle_seconds !== undefined &&
        voiceState.idle_seconds <= 5
          ? "Listening, " + voiceState.idle_seconds + "s left"
          : voiceState.notice || voiceLabel(voiceState.state)}
      </button>
      {voiceState.needs_audio && (
        <button type="button" onClick={() => void voice.current?.resumeAudio()}>
          Enable audio
        </button>
      )}
      <button
        className="icon-button"
        aria-label="Stop speaking"
        onClick={() =>
          void voice.current?.interrupt().catch((e) => setError(e.message))
        }
      >
        <VolumeX size={17} />
      </button>
      <button
        className="icon-button"
        aria-label="End voice"
        disabled={voiceState.state === "closing"}
        onClick={onToggleVoice}
      >
        <Square size={16} />
      </button>
    </div>
  );
}

function MobileChatFocus() {
  useDialogFocus();
  useEffect(() => {
    document
      .querySelector<HTMLElement>(
        ".companion textarea:not(:disabled), .companion .return-to-work",
      )
      ?.focus({ preventScroll: true });
  }, []);
  return null;
}
