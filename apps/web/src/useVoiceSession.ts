import { useCallback, useEffect, useRef, useState } from "react";
import { Voice, type VoiceState } from "./voice";
import { VoiceCoordinator, type VoiceAttempt, type ForegroundVoiceState } from "./voice-coordinator";
import type { VoiceCapture } from "./voice-capture";
import { VOICE_IDLE_SECONDS } from "./voice-idle";
import type { Bootstrap, ChatMessage, UIAction } from "./types";

export function voiceLabel(state: string) {
  return (
    (
      {
        connecting: "Connecting…",
        closing: "Ending voice…",
        listening: "Listening",
        waiting: "Take your time. I’m listening.",
        evaluating: "Listening…",
        thinking: "Thinking…",
        acting: "Saving that…",
        working: "Taking care of that…",
        speaking: "Dani is speaking",
        unresolved: "Ready for your next words",
        disconnected: "Voice disconnected",
        closed: "Voice ended",
        ended: "Voice ended. Say Hey Dani when you need me.",
        draining_startup_audio: "Finishing startup audio…",
        idle_timeout: `Voice ended after ${VOICE_IDLE_SECONDS} quiet seconds`,
      } as Record<string, string>
    )[state] ?? "Voice is on"
  );
}

export type UseVoiceSessionDeps = {
  boot: Bootstrap | null;
  selectedTaskId?: string;
  ensureConversation: () => Promise<string>;
  syncUI: () => Promise<void>;
  showActions: (actions?: UIAction[]) => Promise<void>;
  load: () => Promise<unknown>;
  setError: (message: string) => void;
  setCompanion: (open: boolean) => void;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
};

export function useVoiceSession(deps: UseVoiceSessionDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [voiceState, setVoiceState] = useState<VoiceState | null>(null);
  const [voiceName, setVoiceName] = useState(
    () => localStorage.getItem("eri-voice-live") || "marin",
  );
  const [wakeEnabled, setWakeEnabled] = useState(false);
  const [wakeStatus, setWakeStatus] = useState("");
  const [wakeRuntime, setWakeRuntime] = useState<ForegroundVoiceState>("off");
  const coordinator = useRef<VoiceCoordinator | null>(null);
  const startVoiceRef = useRef<(capture?: VoiceCapture, attempt?: VoiceAttempt) => Promise<void>>(async () => {});
  const glowRef = useRef<HTMLDivElement>(null);
  const voiceGeneration = useRef(0);
  const voice = useRef<Voice | null>(null);
  const lastVoiceReceipt = useRef("");

  useEffect(() => {
    if (!deps.boot?.voice_options) return;
    const options = deps.boot.voice_options.live;
    if (!options) return;
    if (!options.voices.includes(voiceName)) {
      setVoiceName(options.default_voice);
      localStorage.setItem("eri-voice-live", options.default_voice);
    }
  }, [deps.boot?.voice_options, voiceName]);

  const startVoice = useCallback(async (capture?: VoiceCapture, attempt?: VoiceAttempt) => {
    const {
      selectedTaskId,
      ensureConversation,
      syncUI,
      showActions,
      load,
      setError,
      setCompanion,
      setMessages,
    } = depsRef.current;

    if (voice.current) {
      const generation = ++voiceGeneration.current;
      const owner = coordinator.current;
      const previous = voice.current;
      voice.current = null;
      setVoiceState({
        state: "closing",
        error: null,
        text: "",
        closed: false,
        receipts: [],
      });
      owner?.localEnd();
      await previous.stop();
      if (generation !== voiceGeneration.current || coordinator.current !== owner) return;
      setVoiceState(null);
      await owner?.ended();
      setMessages((items) =>
        items.map((item) => ({ ...item, pending: false })),
      );
      return;
    }
    if (!capture && wakeRuntime === "connecting_voice" && coordinator.current) {
      await coordinator.current.cancelStartup();
      return;
    }
    if (!capture && voiceState && ["connecting", "closing"].includes(voiceState.state)) {
      return;
    }
    if (!capture && coordinator.current) {
      await coordinator.current.manual();
      return;
    }
    const generation = ++voiceGeneration.current;
    const owner = coordinator.current;
    setError("");
    setCompanion(true);
    setVoiceState({
      state: "connecting",
      error: null,
      text: "",
      closed: false,
      receipts: [],
    });
    try {
      const identity = ensureConversation();
      const uiReady = syncUI();
      const controller = new Voice(
        (state) => {
          if (voice.current !== controller) return;
          if (state.closed) {
            voice.current = null;
            void controller.stop().then(() => {
              if (generation === voiceGeneration.current && coordinator.current === owner && !voice.current) {
                void owner?.ended();
              }
            });
          }
          setVoiceState(state);
          void showActions(state.ui_actions);
          if (state.text && state.text_id) {
            setMessages((m) => {
              const existing = m.find((item) => item.id === state.text_id);
              if (existing?.content === state.text) return m;
              const message: ChatMessage = {
                id: state.text_id!,
                role: "assistant",
                content: state.text,
                created_at: existing?.created_at ?? new Date().toISOString(),
              };
              return existing
                ? m.map((item) => (item.id === message.id ? message : item))
                : [...m, message];
            });
          }
          const receipt = state.receipts.at(-1);
          if (receipt && receipt !== lastVoiceReceipt.current) {
            lastVoiceReceipt.current = receipt;
            void load().catch(() => {});
          }
        },
        (message) => {
          if (voice.current !== controller) return;
          setMessages((m) =>
            m.some((item) => item.id === message.id)
              ? m.map((item) => (item.id === message.id ? { ...message, created_at: item.created_at ?? message.created_at } : item))
              : [...m, { ...message, created_at: message.created_at ?? new Date().toISOString() }],
          );
        },
        (level) =>
          glowRef.current?.style.setProperty("--voice-level", String(level)),
        (draining) => {
          if (generation === voiceGeneration.current && coordinator.current === owner) owner?.draining(draining);
        },
        () => {
          if (generation === voiceGeneration.current && coordinator.current === owner) owner?.localEnd();
        },
      );
      voice.current = controller;
      await controller.start(
        identity,
        selectedTaskId,
        { voice: voiceName },
        capture,
        attempt,
        uiReady,
      );
    } catch (e) {
      if (generation !== voiceGeneration.current) return;
      voice.current = null;
      setVoiceState(null);
      setError((e as Error).message);
      if (attempt) throw e;
    }
  }, [voiceName, voiceState, wakeRuntime]);

  startVoiceRef.current = startVoice;

  const accountId = deps.boot?.account_id;
  const deviceId = deps.boot?.device_id;
  const workspaceId = deps.boot?.workspace?.id;

  useEffect(() => {
    if (!accountId || !deviceId) return;
    const controller = new VoiceCoordinator(accountId, deviceId, {
      start: (capture, attempt) => startVoiceRef.current(capture, attempt),
      cancel: async () => {
        voiceGeneration.current++;
        const current = voice.current;
        voice.current = null;
        setVoiceState(null);
        await current?.stop();
      },
      status: (state, message, desired) => {
        setWakeRuntime(state);
        setWakeStatus(message);
        setWakeEnabled(desired);
        if (state === "connecting_voice" && !voice.current) {
          setVoiceState({ state: "connecting", error: null, text: "", closed: false, receipts: [] });
        }
        if (["needs_gesture", "permission_blocked"].includes(state)) depsRef.current.setError(message);
      },
    });
    coordinator.current = controller;
    setWakeEnabled(controller.desired);
    void controller.resume();
    const foreground = () => {
      if (document.visibilityState === "visible") void controller.resume();
      else controller.suspend();
    };
    const online = () => {
      if (controller.state === "recovering" || controller.state === "needs_gesture") void controller.resume();
    };
    const accountChanged = (event: StorageEvent) => {
      const scope = accountId + ":" + (workspaceId ?? "personal");
      if (event.key === "eri-auth-scope" && event.newValue !== scope) {
        controller.dispose();
        if (coordinator.current === controller) coordinator.current = null;
        setWakeRuntime("needs_gesture");
        setWakeStatus("Wake paused after an account change. Reload to continue.");
      }
    };
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("online", online);
    window.addEventListener("storage", accountChanged);
    return () => {
      document.removeEventListener("visibilitychange", foreground);
      window.removeEventListener("online", online);
      window.removeEventListener("storage", accountChanged);
      controller.dispose();
      if (coordinator.current === controller) coordinator.current = null;
    };
  }, [accountId, deviceId, workspaceId]);

  return {
    voiceState,
    setVoiceState,
    voiceLive: !!voiceState && !voiceState.closed,
    voiceName,
    setVoiceName,
    wakeEnabled,
    setWakeEnabled,
    wakeStatus,
    wakeRuntime,
    coordinator,
    glowRef,
    voiceGeneration,
    voice,
    startVoice,
  };
}
