---
title: Glassface, Remotea & Eridani Seam Cleanup Plan
type: refactor
date: 2026-12-03
topic: glassface-remotea-eridani-seams
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Glassface, Remotea & Eridani Seam Cleanup Plan

## Goal Capsule

- **Objective:** Eliminate protocol duplication, magic client-name checks, and timeout mismatches across Remotea, Glassface, and Eridani so Glass terminal interactions are governed by explicit negotiated capabilities, one canonical message path, and clear deadline-bounded error reporting.
- **Means:** Negotiate Glass gateway and reader permissions via `ClientFeature` capability flags on `hello` (`KTD1`), remove legacy `glassfaceInput`/`glassfaceDaniInput`/`glassfaceReceipt` in favor of canonical `agentMessage`/`agentMessageReceipt` (`KTD2`), and align end-to-end voice tool timeout budgets and disconnect cancellation across Eridani, Glass, and the DavisPC gateway (`KTD3`).
- **Product authority:** Davin, in the brainstorm and planning session of 2026-12-03. Surrounding cleanup workstreams (moving unmanaged terminals onto `agent_link`, retiring legacy Glass fallback endpoints and `collector.py`, `pgvector` search unification, and `run_coordinator`/`TaskDetails` decomposition) are out of active scope.
- **Execution profile:** Three coordinated PRs across `rdavisdunham/remotea` (U1), `rdavisdunham/Glassface` (U2), and `rdavisdunham/eridani` (U3), verified by CI, merged in sync, and deployed together onto live DavisPC services (U4).
- **Stop conditions:** Stop and re-plan if any desktop Electron surface depends on removed `glassfaceInput`/`glassfaceReceipt` frames, if any repo's CI fails unexpectedly, or if live gateway services run from an unmanaged external checkout.
- **Open blockers:** None.

---

## Product Contract

### Summary

Remotea and the Glassface gateway will drop the legacy `app.name === 'googleglass'` magic string and duplicate `glassfaceInput`/`glassfaceDaniInput` message branches in a clean break, switching strictly to explicit `hello.features` capabilities (still device-gated) and canonical `agentMessage`/`agentMessageReceipt`. Unmanaged desktop terminals will remain on the Glass-to-gateway voice path, hardened with layered deadline budgets and immediate disconnect cancellation so slow or dropped requests surface clear, specific errors instead of colliding with Eridani's 12-second cutoff.

### Problem Frame

The integration between Glass, the local DavisPC gateway, Remotea, and Eridani evolved across multiple milestones. As a result, `remotea` still carried three overlapping message names (`agentMessage`, `glassfaceInput`, `glassfaceDaniInput`), relied on `msg.app.name === 'googleglass'` alongside `glassfaceDeviceId` to authorize reader/gateway privileges, and maintained compatibility code paths that `glassface/gateway/remotea.js` was already only using as fallbacks. Meanwhile, Eridani's 12-second voice tool timeout collided with Glass's 12–15 second gateway HTTP timeouts and the gateway's 8-second send-retry window, risking vague timeout messages instead of concrete gateway errors.

### Key Decisions

- **Keep unmanaged terminal voice tools on Glass → Gateway and harden them.** Moves cleanly within the existing M1/Layer 3 trust boundary without changing managed-run routing or on-glass navigation. Governs R4–R6. *(session-settled: user-directed — chosen over routing unmanaged terminal voice tools over Eridani's `agent_link` or leaving voice routing untouched: preserves local DavisPC gateway control and Glass UI opening behavior while fixing mismatched timeout budgets.)*
- **Clean break between Remotea and Glassface.** Remove legacy `glassfaceInput`, `glassfaceDaniInput`, `glassfaceReceipt`, and `app.name === 'googleglass'` gates from both repos in one synchronized rollout. Governs R1–R3. *(session-settled: user-directed — chosen over keeping compatibility shims in Remotea: Davin controls both Remotea and Glassface on DavisPC and wants the extra legacy surface gone.)*
- **Authorize capabilities with device identity + explicit `hello.features`.** Continue authenticating connections via the configured host token and `glassfaceDeviceId`, using explicit `ClientFeature` flags rather than introducing per-client credential rotation. Governs R1, R3.

### Requirements

**Capability & protocol cleanup (`remotea` ↔ `glassface`)**
- R1. Remotea authorizes Glass gateway and reader privileges from explicit `hello.features` capability flags paired with `glassfaceDeviceId`, without checking `msg.app.name === 'googleglass'`.
- R2. Canonical `agentMessage` (with optional `turn`) and `agentMessageReceipt` are the sole agent-message request and receipt frames in `remotea` and `glassface/gateway/remotea.js`; `glassfaceInput`, `glassfaceDaniInput`, and `glassfaceReceipt` are removed.
- R3. A client sending `app.name === 'googleglass'` without declaring the corresponding `hello.features` receives no Glass gateway or reader privileges, while an authorized device sending neutral `app.name` (`glassface-gateway`) with those capabilities succeeds.

**Voice terminal timeout hardening (`eridani` ↔ `glassface`)**
- R4. Glass terminal voice operations propagate a single per-tool remaining deadline budget across multi-step gateway HTTP requests (lookup, action, and optional refresh), always inside Eridani's per-tool WebSocket waiter timeout.
- R5. When the gateway HTTP call times out on Glass or retries a newly launched session in `gateway/server.js`, Glass returns a concrete tool-specific failure message before Eridani's outer waiter expires, and `start_terminal` returns successfully even if an optional post-start roster refresh has insufficient time left.
- R6. When Glass disconnects from an Eridani voice WebSocket session, Eridani cancels all in-flight `PendingTools` waiters immediately rather than letting them linger until timeout.

### Scope Boundaries

- **In scope:** Remotea protocol/Hub cleanup, Glassface gateway/device protocol + deadline hardening + legacy patch/script updates, Eridani voice timeout alignment + `cancel_all` cleanup, and synchronized deployment on DavisPC.
- **Explicitly deferred (Workstreams #2–#4):** Moving unmanaged terminals onto `agent_link`, deleting `/api/glassface/dani/*` fallback routes, retiring `collector.py`, migrating `Memory`/`SearchDocument` onto `pgvector`, and decomposing `run_coordinator.py`/`TaskDetails.tsx`.

### How This Work Fits Together
<!-- ce-section: work-relationships -->

This plan executes Workstream #1 from the Jarvis post-audit roadmap. Completing the clean break onto `ClientFeature` capabilities and `agentMessage` simplifies Remotea's Hub and Glassface gateway surface cleanly ahead of any future collector or legacy Dani route retirement (Workstream #2), while Workstreams #3 (`pgvector`) and #4 (backend/UI splits) are independent follow-ups in `eridani`.

---

## Planning Contract

### Key Technical Decisions

- **KTD1 (`ClientFeature` capabilities):** Extend `ClientFeature` in `remotea/server/src/shared/remote-host-protocol.ts` from `'focus'` to `'focus' | 'glassfaceGateway' | 'glassfaceReader'`. `Hub.hello()` drops `conn.googleGlass` and authorizes `isGlassGateway(conn)` / `isGlassReader(conn)` using `conn.device.id === glassfaceDeviceId` plus `conn.features`. Unrecognized feature strings remain tolerated by `parseClientMsg`.
- **KTD2 (Canonical `agentMessage` only):** Collapse `ClientMsg` variants `glassfaceInput` and `glassfaceDaniInput` into `agentMessage` (`turn?: string`) and collapse `ServerMsg` `glassfaceReceipt` into `agentMessageReceipt`. Update `GlassfaceInput` in `remotea/server/remote-server/src/glassface-input.ts` and `RemoteaHost` in `glassface/gateway/remotea.js` unconditionally, removing `'glassfaceInput'` from `ServerFeature`.
- **KTD3 (Aligned deadline hierarchy):** Align three tiers so inner layers always expire with margin before outer layers:
  - `gateway/server.js`: cap `POST /v1/voice/terminals/:id/send` new-launch polling retry (`waitUntil`) at `5000` ms.
  - `device/glassface.py`: wrap Remotea voice tools in a per-tool remaining-deadline budget (`list_terminals` / `open_terminal`: `9.5s`, `read_terminal`: `10.0s`, `close_terminal`: `13.0s`, `send_terminal_message`: `14.5s`, `start_terminal`: `16.5s`, skipping optional post-start roster refresh if `< 1.0s` remains) and map `(TimeoutError, socket.timeout)` to a clear message.
  - `eridani/apps/api/jarvis/glassface_voice.py`: keep `TOOL_TIMEOUT_SECONDS = 12.0` default and add `TOOL_TIMEOUT_OVERRIDES = {"start_terminal": 20.0, "send_terminal_message": 18.0, "close_terminal": 16.0}`, plus `PendingTools.cancel_all()` called in the `finally:` block of both Gemini and GPT-Live WebSocket handlers.

### Sequencing

Units U1 (`remotea`), U2 (`glassface`), and U3 (`eridani`) touch separate repositories and can be implemented and locally verified before synchronized PR merge and live DavisPC service restart in U4. Do **not** modify live `/home/davin/jarvis/remotea/server` until U1 merges to `main`.

---

## Implementation Units

### U1. Remotea Capability Scopes & Canonical `agentMessage` (`remotea`)
- **Goal:** Authorize Glass roles via `ClientFeature` (`'glassfaceGateway'`, `'glassfaceReader'`) and remove `glassfaceInput`/`glassfaceDaniInput`/`glassfaceReceipt` and `conn.googleGlass`.
- **Requirements:** R1, R2, R3.
- **Files:** `src/shared/remote-host-protocol.ts`, `remote-server/src/glassface-input.ts`, `remote-server/src/hub.ts`, `remote-server/scripts/e2e-agent-message.cjs`, `remote-server/tests/{agent-message,dani-pty-smoke,glassface-dani,glassface-input,glassface-reader}.test.ts`.
- **Verification:** `npm --prefix remote-server run build`, `npm --prefix remote-server test`, and root `npx tsc --noEmit` in `/home/davin/jarvis/remotea/remotea`.

### U2. Glassface Protocol Migration & Deadline Hardening (`glassface`)
- **Goal:** Send `hello.features` (`['glassfaceGateway', 'glassfaceReader']`, or `[]` when `!wantsReader`), use `agentMessage`/`agentMessageReceipt` unconditionally, tighten gateway send retry to `5000` ms, enforce per-tool remaining deadline budgets in `device/glassface.py`, and update gateway/device tests + helper scripts.
- **Requirements:** R1–R5.
- **Files:** `gateway/remotea.js`, `gateway/server.js`, `device/glassface.py`, `gateway/test/*.test.js`, `device/test_client.py`, `integrations/remotea/{primary-upgrade,dani-keeper-check}.cjs`.
- **Verification:** `node --test gateway/test/*.test.js`, Python device & bench test suites.

### U3. Eridani Voice Timeout Alignment & Disconnect Cleanup (`eridani`)
- **Goal:** Add per-tool timeout overrides matching `device/glassface.py`, surface the tool name in timeout errors, and cancel pending waiters immediately on Glass disconnect.
- **Requirements:** R4, R5, R6.
- **Files:** `apps/api/jarvis/glassface_voice.py`, `tests/test_glassface_voice.py`.
- **Verification:** `ruff check`, `pytest --noconftest -q tests/test_glassface_voice.py tests/test_drift_guards.py -k "not test_ui_show_opens_every_page_in_its_enum"`, and `python -m scripts.app_eval.runner validate`.

### U4. Synchronized PR Merges & Live DavisPC Rollout
- **Goal:** Verify green CI, merge PRs across `remotea`, `Glassface`, and `eridani`, sync local checkouts (including live `/home/davin/jarvis/remotea/server`), rebuild `remote-server`, and restart live user daemons cleanly.
- **Files:** Operational sync on `/home/davin/jarvis/{eridani,remotea/server,remotea/remotea,glassface}`.

---

## Verification Contract

- **Remotea:** `remote-server` TypeScript build, root typecheck, and Vitest suite (74 files) must pass after final edits; GitHub CI must pass on PR before merge.
- **Glassface:** All `gateway/test/*.test.js`, device tests, and bench tests must pass after final edits (plus GitHub CI if configured).
- **Eridani:** `ruff` correctness check, `test_glassface_voice.py`, non-DB `test_drift_guards.py`, and `scripts.app_eval.runner validate` must pass locally; full GitHub Actions selective CI must pass before merge.

## Definition of Done

- Plan artifact committed with implementation in `eridani`, all three PRs green and merged, local checkouts up to date, and live `remotea.service` + gateway verified healthy.
