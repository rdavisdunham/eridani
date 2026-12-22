import { useEffect, useState } from "react";
import { Check, Laptop, Server, ShieldAlert } from "lucide-react";
import { api, post } from "./api";

interface PairingInfo {
  id: string;
  user_code: string;
  kind: "server" | "app";
  name: string;
  machine_id?: string | null;
  tailscale_node_id?: string | null;
  tailscale_dns_name?: string | null;
  port?: number | null;
  status: string;
  expires_at: string;
}

export function DevicePairView({
  code,
  onDone,
  onOpenSettings,
}: {
  code: string;
  onDone: () => void;
  onOpenSettings: () => void;
}) {
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<"approved" | "denied" | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setOutcome(null);
    api<PairingInfo>(`/remotea/pairings/${encodeURIComponent(code)}`)
      .then((data) => {
        if (!active) return;
        setPairing(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Could not load this device request.");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [code]);

  async function approve() {
    if (!pairing) return;
    setBusy(true);
    setError("");
    try {
      await post(`/remotea/pairings/${pairing.id}/approve`, {});
      setOutcome("approved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this device.");
    } finally {
      setBusy(false);
    }
  }

  async function deny() {
    if (!pairing) return;
    setBusy(true);
    setError("");
    try {
      await post(`/remotea/pairings/${pairing.id}/deny`, {});
      setOutcome("denied");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not deny this request.");
    } finally {
      setBusy(false);
    }
  }

  const isServer = pairing?.kind === "server";

  return (
    <main className="device-pair-page" style={{ maxWidth: 480, margin: "48px auto", padding: 24 }}>
      <div className="settings-panel" style={{ display: "grid", gap: 16, padding: 24 }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>Add device to Eridani</h1>

        {loading && <p className="settings-muted">Checking code {code}…</p>}

        {!loading && error && !pairing && (
          <>
            <div className="error-banner" role="alert" style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <ShieldAlert size={16} aria-hidden />
              <span>{error}</span>
            </div>
            <div>
              <button className="btn btn-ghost" onClick={onDone}>Back to Eridani</button>
            </div>
          </>
        )}

        {!loading && pairing && outcome === "approved" && (
          <>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <Check size={20} aria-hidden />
              <strong>Added {pairing.name}.</strong>
            </div>
            <p className="settings-muted" style={{ margin: 0 }}>
              You can return to your {isServer ? "terminal" : "remotea app"} — it will finish connecting automatically.
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn btn-primary" onClick={onOpenSettings}>Open remotea settings</button>
              <button className="btn btn-ghost" onClick={onDone}>Done</button>
            </div>
          </>
        )}

        {!loading && pairing && outcome === "denied" && (
          <>
            <p style={{ margin: 0 }}>Denied the request from <strong>{pairing.name}</strong>.</p>
            <div>
              <button className="btn btn-ghost" onClick={onDone}>Back to Eridani</button>
            </div>
          </>
        )}

        {!loading && pairing && !outcome && (
          <>
            <div className="settings-item" style={{ display: "flex", gap: 12, alignItems: "center", padding: 12 }}>
              {isServer ? <Server size={24} aria-hidden /> : <Laptop size={24} aria-hidden />}
              <div style={{ display: "grid", gap: 2 }}>
                <strong>{pairing.name}</strong>
                <span className="settings-muted">
                  {isServer ? "remotea server" : "remotea app"}
                  {pairing.tailscale_dns_name ? ` · ${pairing.tailscale_dns_name}` : ""}
                </span>
              </div>
            </div>

            <div style={{ textAlign: "center", padding: "12px 0" }}>
              <div className="settings-muted" style={{ fontSize: 12, marginBottom: 4 }}>Confirm this code matches your device</div>
              <div style={{ fontSize: 28, fontWeight: 700, letterSpacing: "0.12em", fontFamily: "monospace" }}>
                {pairing.user_code}
              </div>
            </div>

            <p className="settings-muted" style={{ margin: 0, fontSize: 13 }}>
              {isServer
                ? "Adding this server lets it connect to Eridani and run coding agents in repositories you approve."
                : "Adding this app lets it see your servers, connect over Tailscale, and manage access requests."}
            </p>

            {error && <div className="error-banner" role="alert">{error}</div>}

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn btn-ghost" disabled={busy} onClick={() => void deny()}>Cancel</button>
              <button className="btn btn-primary" disabled={busy} onClick={() => void approve()}>
                {busy ? "Adding…" : "Add device"}
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
