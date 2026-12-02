import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, post } from "./api";
import { setupActive, type OrganizationProposal, type SetupFocus, type SetupMode, type SetupSession } from "./setup-model";
import type { Bootstrap, ChatMessage } from "./types";

export type UseSetupFlowDeps = {
  boot: Bootstrap | null;
  activeConversation: string | null;
  conversationRef: React.MutableRefObject<string | null>;
  setActiveConversation: React.Dispatch<React.SetStateAction<string | null>>;
  conversationEpoch: React.MutableRefObject<number>;
  thinking: boolean;
  chatSubmitLock: React.MutableRefObject<boolean>;
  voiceActive: boolean;
  voiceLive: boolean;
  setCompanion: React.Dispatch<React.SetStateAction<boolean>>;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setConversationHistoryOff: React.Dispatch<React.SetStateAction<boolean>>;
  setError: (message: string) => void;
  setToast: (message: string) => void;
  retryRef: React.MutableRefObject<null | (() => Promise<void>)>;
  guidedRetries: React.MutableRefObject<Map<string, () => Promise<boolean>>>;
  startVoice: () => Promise<void>;
  focusChat: () => void;
  load: () => Promise<unknown>;
};

export function useSetupFlow(deps: UseSetupFlowDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [setupSession, setSetupSession] = useState<SetupSession | null>(null);
  const inSetup =
    setupActive(setupSession) &&
    !!deps.activeConversation &&
    setupSession?.conversation_id === deps.activeConversation;
  const setupVoice = useRef(false);
  const [treeReview, setTreeReview] = useState<OrganizationProposal | null>(null);
  const [memoryReview, setMemoryReview] = useState(false);
  const [finishingSetup, setFinishingSetup] = useState(false);
  const [setupModeFor, setSetupModeFor] = useState<SetupFocus | null>(null);
  // Bumped by `setup.changed` events (and while a proposal is being built) to re-read the setup state.
  const [setupSignal, setSetupSignal] = useState(0);

  const setupScope = deps.boot && !deps.boot.workspace?.id ? deps.boot.account_id : null;
  useEffect(() => {
    if (!setupScope) {
      setSetupSession(null);
      return;
    }
    let live = true;
    void api<SetupSession>("/setup")
      .then((session) => {
        if (live) setSetupSession(session);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [setupScope, setupSignal]);

  const setupProposing = setupSession?.status === "proposing";
  useEffect(() => {
    // Fallback while the change feed is down: the proposal takes a minute or so on Terra.
    if (!setupProposing) return;
    const timer = setInterval(() => setSetupSignal((v) => v + 1), 5000);
    return () => clearInterval(timer);
  }, [setupProposing]);

  async function openTreeReview(proposalId: string) {
    try {
      setTreeReview(await api<OrganizationProposal>("/setup/proposals/" + encodeURIComponent(proposalId)));
    } catch (e) {
      depsRef.current.setError((e as Error).message);
    }
  }

  const setupWasProposing = useRef(false);
  useEffect(() => {
    const finished = setupWasProposing.current && !setupProposing;
    setupWasProposing.current = setupProposing;
    if (!finished || !setupSession || !inSetup) return;
    let live = true;
    const d = depsRef.current;
    // Dani's message about the proposal is in the setup conversation; show it, then open the review.
    const id = setupSession.conversation_id;
    if (id && !deps.thinking && !d.chatSubmitLock.current) {
      void api<{ id: string; messages: ChatMessage[] }>("/conversations/" + id)
        .then((data) => {
          if (live && d.conversationRef.current === data.id) d.setMessages(data.messages);
        })
        .catch(() => {});
    }
    if (setupSession.status === "reviewing" && setupSession.tree_proposal_id) {
      void openTreeReview(setupSession.tree_proposal_id);
    } else if (setupSession.status === "reviewing" && setupSession.memory_candidates?.length) {
      setMemoryReview(true);
    }
    return () => {
      live = false;
    };
  }, [setupProposing, setupSession, inSetup, deps.thinking]);

  const voiceWasLive = useRef(false);
  useEffect(() => {
    const ended = voiceWasLive.current && !deps.voiceLive;
    voiceWasLive.current = deps.voiceLive;
    // Ending voice returns to the same setup conversation, typed.
    if (!ended || !setupVoice.current) return;
    setupVoice.current = false;
    if (!inSetup) return;
    void post<SetupSession>("/setup/mode", { mode: "typed" })
      .then(setSetupSession)
      .catch(() => {});
  }, [deps.voiceLive, inSetup]);

  /** Set up with Dani: open (or resume) the setup conversation, then start the chosen mode. */
  async function startSetup(mode: SetupMode, focus: SetupFocus = "both") {
    const d = depsRef.current;
    flushSync(() => d.setCompanion(true));
    if (d.voiceActive || d.voiceLive) {
      throw Error("Voice is already active. End voice, then start setup with Dani.");
    }
    if (mode === "typed" && !d.boot?.capabilities.chat) {
      throw Error("Typing needs a configured task agent. Try voice mode, or fill out the form.");
    }
    if (d.thinking || d.chatSubmitLock.current) {
      throw Error("Your previous message is still being sent. Try setup again when it finishes.");
    }
    const session = await post<SetupSession>("/setup/start", { mode, focus });
    d.conversationEpoch.current += 1;
    const data = await api<{ id: string; private: boolean; messages: ChatMessage[] }>(
      "/conversations/" + session.conversation_id,
    );
    d.conversationRef.current = data.id;
    d.setActiveConversation(data.id);
    sessionStorage.setItem("jarvis-conversation", data.id);
    d.retryRef.current = null;
    d.guidedRetries.current.clear();
    d.setMessages(data.messages);
    d.setConversationHistoryOff(data.private);
    setSetupSession(session);
    if (mode === "voice") {
      setupVoice.current = true;
      await d.startVoice();
    } else {
      d.focusChat();
    }
  }

  async function switchSetupToVoice() {
    try {
      setSetupSession(await post<SetupSession>("/setup/mode", { mode: "voice" }));
      setupVoice.current = true;
      await depsRef.current.startVoice();
    } catch (e) {
      depsRef.current.setError((e as Error).message);
    }
  }

  async function refreshSetup() {
    setSetupSession(await api<SetupSession>("/setup"));
  }

  async function finishSetup(deleteConversation = false) {
    const d = depsRef.current;
    const session = await post<SetupSession>("/setup/finish", {
      status: "completed",
      delete_conversation: deleteConversation,
    });
    setFinishingSetup(false);
    setSetupSession(session);
    const id = session.conversation_id;
    if (id && d.conversationRef.current === id) {
      if (deleteConversation) {
        d.conversationRef.current = null;
        d.setActiveConversation(null);
        d.setMessages([]);
        sessionStorage.removeItem("jarvis-conversation");
      } else {
        void api<{ id: string; messages: ChatMessage[] }>("/conversations/" + id)
          .then((data) => {
            if (d.conversationRef.current === data.id) d.setMessages(data.messages);
          })
          .catch(() => {});
      }
    }
    void d.load().catch(() => {});
    d.setToast("Setup finished. Update it any time from Settings or Memory.");
  }

  /** Finishing with history off first offers to delete the kept setup transcript (decision 7). */
  function requestFinishSetup() {
    if (setupSession?.history_off) setFinishingSetup(true);
    else void finishSetup().catch((e) => depsRef.current.setError((e as Error).message));
  }

  async function proposeSetup() {
    try {
      setSetupSession(await post<SetupSession>("/setup/propose", {}));
    } catch (e) {
      depsRef.current.setError((e as Error).message);
    }
  }

  return {
    setupSession,
    setSetupSession,
    inSetup,
    treeReview,
    setTreeReview,
    memoryReview,
    setMemoryReview,
    finishingSetup,
    setFinishingSetup,
    setupModeFor,
    setSetupModeFor,
    setSetupSignal,
    startSetup,
    switchSetupToVoice,
    openTreeReview,
    refreshSetup,
    finishSetup,
    requestFinishSetup,
    proposeSetup,
  };
}
