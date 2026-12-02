import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, ApiError, post } from "./api";
import { useWork, workActive, workAttention, type WorkItem } from "./Activity";
import { focusComposer, startNewConversation } from "./chat-focus";
import { chatTimeline, mergeWorkReplies } from "./chat-timeline";
import { chatSendStarted, observeWorkRendered } from "./clientLatency";
import type { NoteRecord } from "./Notes";
import { useReplyStreams } from "./ReplyPreview";
import type { Bootstrap, ChatMessage } from "./types";
import type { Voice, VoiceState } from "./voice";

export type UseChatSessionDeps = {
  boot: Bootstrap | null;
  companion: boolean;
  setCompanion: React.Dispatch<React.SetStateAction<boolean>>;
  selectedTaskId: string | null;
  inSetup: boolean;
  voice: React.MutableRefObject<Voice | null>;
  voiceState: VoiceState | null;
  setVoiceState: React.Dispatch<React.SetStateAction<VoiceState | null>>;
  voiceGeneration: React.MutableRefObject<number>;
  syncUI: () => Promise<void>;
  retryRef: React.MutableRefObject<null | (() => Promise<void>)>;
  setError: (message: string) => void;
  setSyncWarning: (message: string) => void;
  setNoteEditor: React.Dispatch<React.SetStateAction<NoteRecord | null>>;
};

export function useChatSession(deps: UseChatSessionDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const conversationRef = useRef<string | null>(null);
  const conversationEpoch = useRef(0);
  const [activeConversation, setActiveConversation] = useState<string | null>(null);
  const [conversationHistoryOff, setConversationHistoryOff] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatText, setChatText] = useState("");
  const [thinking, setThinking] = useState(false);

  const work = useWork(
    !!deps.boot,
    (deps.boot?.account_id ?? "") + ":" + (deps.boot?.workspace?.id ?? "personal"),
    activeConversation,
  );
  const chatAnchors = useRef({
    conversation: conversationRef.current,
    items: new Map<string, string | null>(),
  });
  if (chatAnchors.current.conversation !== conversationRef.current) {
    chatAnchors.current = { conversation: conversationRef.current, items: new Map() };
  }
  const conversationWork = work.chatItems.filter(
    (item) => item.conversation_id === conversationRef.current,
  );
  const chatEntries = chatTimeline(
    messages,
    conversationWork,
    chatAnchors.current.items,
  );
  // Typed requests Dani is still working on: a thinking bubble, then her reply streaming in (ReplyPreview).
  const pendingReplies = conversationWork
    .filter((item) => workActive(item) && !item.voice_session_id)
    .map((item) => item.id);
  const replyStreams = useReplyStreams(pendingReplies);
  const streamedLength = Object.values(replyStreams).reduce(
    (total, text) => total + text.length,
    0,
  );

  useEffect(() => {
    setMessages((current) =>
      mergeWorkReplies(
        current,
        work.chatItems.filter(
          (item) => item.conversation_id === conversationRef.current,
        ),
      ),
    );
  }, [work.chatItems]);

  useEffect(() => {
    if (!deps.companion) return;
    const stop: Array<() => void> = [];
    for (const element of document.querySelectorAll<HTMLElement>(
      ".message.assistant[data-native-id]",
    )) {
      const match = /^work:([0-9a-f-]{36}):assistant:(\d+)$/.exec(
        element.dataset.nativeId ?? "",
      );
      if (match) {
        stop.push(
          observeWorkRendered(element, match[1], Number(match[2]), "work_reply_rendered"),
        );
      }
    }
    return () => stop.forEach((cleanup) => cleanup());
  }, [messages, deps.companion]);

  const presentedSearchWork = useRef(new Set<string>());
  useEffect(() => {
    if (!deps.companion) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (document.visibilityState !== "visible") return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const native = entry.target.getAttribute("data-native-id");
          const item = work.chatItems.find((w) => w.response_native_id === native);
          if (
            !item ||
            item.voice_session_id ||
            !item.finished_at ||
            !native ||
            presentedSearchWork.current.has(native)
          ) {
            continue;
          }
          presentedSearchWork.current.add(native);
          void post("/search/events", { work_id: item.id, kind: "presented" }).catch(
            () => presentedSearchWork.current.delete(native),
          );
        }
      },
      { threshold: 0.25 },
    );
    document
      .querySelectorAll(".messages .message.assistant")
      .forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [deps.companion, messages, work.chatItems]);

  const activeWork = work.items.filter(workActive).length;
  const attentionWork = work.items.filter((item) => workAttention(item) && !item.seen).length;

  const messageEnd = useRef<HTMLDivElement>(null);
  const chatInput = useRef<HTMLTextAreaElement>(null);
  const chatSubmitLock = useRef(false);
  const guidedRetries = useRef(new Map<string, () => Promise<boolean>>());
  const focusChat = () => focusComposer(chatInput);

  // Follow new chat output only while the reader is at (or near) the bottom; never
  // yank someone who scrolled up to reread. Their own new message always scrolls.
  const chatPinned = useRef(true);
  const lastMessage = messages.at(-1);
  useEffect(() => {
    if (!chatPinned.current && lastMessage?.role !== "user") return;
    chatPinned.current = true;
    messageEnd.current?.scrollIntoView({
      block: "nearest",
      behavior: "smooth",
    });
  }, [
    messages.length,
    lastMessage?.id,
    lastMessage?.content,
    thinking,
    chatEntries.length,
    pendingReplies.length,
    streamedLength,
  ]);

  useEffect(() => {
    if (!deps.companion) return;
    const frame = requestAnimationFrame(() => {
      if (!depsRef.current.voice.current && chatInput.current && !chatInput.current.disabled) {
        focusChat();
      } else {
        document.getElementById("eri-conversation")?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [deps.companion]);

  async function ensureConversation() {
    if (conversationRef.current) return conversationRef.current;
    const epoch = conversationEpoch.current;
    const data = await post<{ id: string; private: boolean }>("/conversations", {});
    if (epoch !== conversationEpoch.current) {
      throw Error("The conversation changed before it was ready.");
    }
    setConversationHistoryOff(data.private);
    conversationRef.current = data.id;
    setActiveConversation(data.id);
    sessionStorage.setItem("jarvis-conversation", data.id);
    return data.id;
  }

  async function openNoteConversation(id: string) {
    const d = depsRef.current;
    if (d.voice.current) {
      d.setError("End voice before switching conversations.");
      return;
    }
    try {
      const data = await api<{
        id: string;
        private: boolean;
        messages: ChatMessage[];
      }>("/conversations/" + id);
      conversationRef.current = data.id;
      setActiveConversation(data.id);
      sessionStorage.setItem("jarvis-conversation", data.id);
      setMessages(data.messages);
      setConversationHistoryOff(data.private);
      d.setNoteEditor(null);
      d.setCompanion(true);
    } catch (e) {
      d.setError((e as Error).message);
    }
  }

  async function resetConversation() {
    const d = depsRef.current;
    d.voiceGeneration.current += 1;
    const previous = d.voice.current;
    d.voice.current = null;
    d.setVoiceState(
      previous
        ? {
            state: "closing",
            error: null,
            text: "",
            closed: false,
            receipts: [],
          }
        : null,
    );
    if (previous) await previous.stop();
    conversationRef.current = null;
    setActiveConversation(null);
    sessionStorage.removeItem("jarvis-conversation");
    d.retryRef.current = null;
    guidedRetries.current.clear();
    setConversationHistoryOff(false);
    setMessages([]);
    setChatText("");
    flushSync(() => d.setVoiceState(null));
    d.setError("");
  }

  function newChat() {
    conversationEpoch.current += 1;
    chatSubmitLock.current = false;
    setThinking(false);
    // Focus inside the click so mobile browsers may open the keyboard, then again after the reset.
    return startNewConversation(focusChat, resetConversation, !!depsRef.current.voice.current);
  }

  async function sendChat(
    e?: React.FormEvent,
    requestedMessage?: string,
    rememberRetry?: (retry: (() => Promise<boolean>) | null) => void,
  ) {
    e?.preventDefault();
    const d = depsRef.current;
    const content = (requestedMessage ?? chatText).trim();
    if (!content || thinking || chatSubmitLock.current || d.voice.current) return false;
    const turn_id = crypto.randomUUID();
    const epoch = conversationEpoch.current;
    const setupTurn = d.inSetup && requestedMessage === undefined;
    chatSendStarted(turn_id);
    if (requestedMessage === undefined) setChatText("");
    setMessages((m) => [
      ...m,
      { id: turn_id, role: "user", content, created_at: new Date().toISOString() },
    ]);
    let conversation_id: string | undefined;
    async function submit() {
      const cur = depsRef.current;
      if (epoch !== conversationEpoch.current || chatSubmitLock.current || cur.voice.current) {
        return false;
      }
      chatSubmitLock.current = true;
      setThinking(true);
      cur.setError("");
      try {
        conversation_id ??= await ensureConversation();
        if (epoch !== conversationEpoch.current) return false;
        await cur.syncUI();
        if (epoch !== conversationEpoch.current) return false;
        await post<WorkItem>("/work", {
          turn_id,
          conversation_id,
          message: content,
          focus: cur.selectedTaskId,
          ...(setupTurn ? { purpose: "setup" } : {}),
        });
        if (epoch !== conversationEpoch.current) return true;
        cur.retryRef.current = null;
        rememberRetry?.(null);
        await work
          .refresh()
          .catch(() =>
            cur.setSyncWarning(
              "Request accepted. Progress will refresh when the connection returns.",
            ),
          );
        return true;
      } catch (e) {
        if (epoch !== conversationEpoch.current) return false;
        const err = e as ApiError;
        cur.setError(err.message);
        if (err.code === "NETWORK" || err.code === "IN_PROGRESS") {
          cur.retryRef.current = async () => {
            await submit();
          };
          rememberRetry?.(submit);
        } else {
          cur.retryRef.current = null;
          rememberRetry?.(null);
        }
        return false;
      } finally {
        if (epoch === conversationEpoch.current) {
          chatSubmitLock.current = false;
          setThinking(false);
        }
      }
    }
    return submit();
  }

  async function startGuidedConversation(message: string) {
    const d = depsRef.current;
    flushSync(() => d.setCompanion(true));
    if (d.voice.current || (d.voiceState && !d.voiceState.closed)) {
      throw Error(
        "Voice is already active. Ask Dani to help with setup, or end voice and try again.",
      );
    }
    if (!d.boot?.capabilities.chat) {
      throw Error(
        "Chat needs a configured task agent. You can still make these changes with the form.",
      );
    }
    if (thinking || chatSubmitLock.current) {
      throw Error(
        "Your previous message is still being sent. Try setup again when it finishes.",
      );
    }
    focusChat();
    const retry = guidedRetries.current.get(message);
    const accepted = retry
      ? await retry()
      : await sendChat(undefined, message, (next) => {
          if (next) guidedRetries.current.set(message, next);
          else guidedRetries.current.delete(message);
        });
    if (!accepted) {
      throw Error(
        "Setup could not be confirmed. Your answers are saved; retry to check the same request.",
      );
    }
  }

  return {
    conversationRef,
    conversationEpoch,
    activeConversation,
    setActiveConversation,
    conversationHistoryOff,
    setConversationHistoryOff,
    messages,
    setMessages,
    chatText,
    setChatText,
    thinking,
    setThinking,
    work,
    chatEntries,
    pendingReplies,
    replyStreams,
    activeWork,
    attentionWork,
    messageEnd,
    chatInput,
    chatPinned,
    chatSubmitLock,
    guidedRetries,
    focusChat,
    ensureConversation,
    openNoteConversation,
    newChat,
    sendChat,
    startGuidedConversation,
  };
}
