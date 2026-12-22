// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DevicePairView } from "./DevicePairView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("./api", () => ({
  api: vi.fn(),
  post: vi.fn(),
}));

import { api, post } from "./api";

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("DevicePairView", () => {
  let host: HTMLDivElement, root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("shows pairing details and approves the device", async () => {
    vi.mocked(api).mockResolvedValueOnce({
      id: "pair-1",
      user_code: "ABCD-EFGH",
      kind: "server",
      name: "k7",
      tailscale_dns_name: "k7.tail957c2.ts.net",
      status: "pending",
      expires_at: "2026-12-22T01:00:00Z",
    });
    vi.mocked(post).mockResolvedValueOnce({ pairing: { id: "pair-1", status: "approved" } });

    act(() => root.render(<DevicePairView code="ABCD-EFGH" onDone={vi.fn()} onOpenSettings={vi.fn()} />));
    await flush();

    expect(host.textContent).toContain("k7");
    expect(host.textContent).toContain("ABCD-EFGH");
    expect(host.textContent).toContain("remotea server");

    const addBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Add device");
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });
    await flush();

    expect(post).toHaveBeenCalledWith("/remotea/pairings/pair-1/approve", {});
    expect(host.textContent).toContain("Added k7.");
  });

  it("shows an error for an expired or unknown code", async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error("This pairing code has expired."));
    act(() => root.render(<DevicePairView code="OLD1-2345" onDone={vi.fn()} onOpenSettings={vi.fn()} />));
    await flush();
    expect(host.textContent).toContain("This pairing code has expired.");
  });
});
