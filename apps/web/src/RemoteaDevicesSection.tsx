import { useCallback, useEffect, useState } from "react";
import { Laptop, Server } from "lucide-react";
import { api, post } from "./api";
import { SettingRow } from "./SettingsLayout";

export interface RemoteaDeviceItem {
  id: string;
  kind: "server" | "app";
  name: string;
  tailscale_node_id?: string | null;
  tailscale_dns_name?: string | null;
  connected?: boolean;
  last_seen_at?: string | null;
  version?: string | null;
}

export interface RemoteaWantedItem {
  id: string;
  tailscale_node_id: string;
  name: string;
  tailscale_dns_name?: string | null;
  last_seen_at?: string | null;
}

interface DevicesPayload {
  devices: RemoteaDeviceItem[];
  wanted: RemoteaWantedItem[];
}

export function RemoteaDevicesSection({ readOnly, onChanged }: { readOnly: boolean; onChanged: () => void }) {
  const [data, setData] = useState<DevicesPayload | null>(null);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    void api<DevicesPayload>("/remotea/devices")
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load devices."));
  }, []);

  useEffect(() => {
    load();
    const handler = () => load();
    window.addEventListener("eri-agents-changed", handler);
    return () => window.removeEventListener("eri-agents-changed", handler);
  }, [load]);

  async function act(id: string, path: string) {
    setBusyId(id);
    setError("");
    try {
      await post(path, {});
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed.");
    } finally {
      setBusyId("");
    }
  }

  if (!data && !error) return null;

  return (
    <>
      {error && <p className="error-banner" role="alert">{error}</p>}
      {data?.wanted.map((w) => (
        <SettingRow
          key={w.id}
          label={`${w.name} wants to connect`}
          hint={w.tailscale_dns_name || w.tailscale_node_id}
        >
          <span style={{ display: "inline-flex", gap: 6 }}>
            <button
              className="btn btn-primary btn-sm"
              disabled={readOnly || busyId === w.id}
              onClick={() => void act(w.id, `/remotea/wanted/${w.id}/approve`)}
            >
              Add
            </button>
            <button
              className="btn btn-ghost btn-sm"
              disabled={readOnly || busyId === w.id}
              onClick={() => void act(w.id, `/remotea/wanted/${w.id}/dismiss`)}
            >
              Dismiss
            </button>
          </span>
        </SettingRow>
      ))}
      {data?.devices.map((d) => (
        <SettingRow
          key={d.id}
          label={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {d.kind === "server" ? <Server size={14} aria-hidden /> : <Laptop size={14} aria-hidden />}
              <span>{d.name}</span>
            </span>
          }
          hint={[
            d.kind === "server" ? "Server" : "App",
            d.tailscale_dns_name || (d.tailscale_node_id ? `node ${d.tailscale_node_id}` : null),
            d.kind === "server" ? (d.connected ? "Connected" : "Offline") : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          {!readOnly && (
            <button
              className="btn btn-danger btn-sm"
              disabled={busyId === d.id}
              onClick={() => void act(d.id, `/remotea/devices/${d.id}/remove`)}
            >
              Remove
            </button>
          )}
        </SettingRow>
      ))}
    </>
  );
}
