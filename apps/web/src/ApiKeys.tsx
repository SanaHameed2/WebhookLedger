import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createApiKey, listApiKeys, revokeApiKey } from "./api";
import type { ApiKeyRow, NewApiKey } from "./api";

const ROLES = ["viewer", "operator", "admin"];
const field = "mt-1 rounded border border-slate-300 bg-white px-2 py-1";

/** Admin-only section. Keys are shown once, on creation; the list never contains the secret. */
export function ApiKeys({ workspaceId }: { workspaceId: string }) {
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [name, setName] = useState("");
  const [role, setRole] = useState("viewer");
  const [created, setCreated] = useState<NewApiKey | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setKeys(await listApiKeys(workspaceId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load API keys");
    }
  }, [workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setCreated(await createApiKey(workspaceId, name.trim(), role));
      setName("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create key");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (k: ApiKeyRow) => {
    if (!window.confirm(`Revoke "${k.name}"? Any system using it will stop working immediately.`)) return;
    setBusy(true);
    setError("");
    try {
      await revokeApiKey(workspaceId, k.id);
      if (created?.id === k.id) setCreated(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke key");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">API keys</h2>
      <p className="text-slate-500">For server-to-server calls. Send it as <code>Authorization: Bearer KEY</code>.</p>

      <ul className="divide-y divide-slate-200">
        {keys.map((k) => (
          <li key={k.id} className="py-2">
            <strong>{k.name}</strong> · {k.role} · prefix <code>{k.prefix}</code>
            {k.revoked_at ? (
              <span className="text-red-700"> · revoked</span>
            ) : (
              <button type="button" disabled={busy} className="ml-3 text-red-700 underline" onClick={() => void revoke(k)}>
                Revoke
              </button>
            )}
            <div className="text-slate-500">
              created {k.created_at.replace(/\.\d+/, "")}
              {k.last_used_at ? `, last used ${k.last_used_at.replace(/\.\d+/, "")}` : ", never used"}
            </div>
          </li>
        ))}
      </ul>

      {created && (
        <div className="rounded border border-amber-400 bg-amber-50 p-3">
          <p>Copy this API key now. It is shown only once.</p>
          <p className="break-all font-mono">{created.api_key}</p>
        </div>
      )}

      <form onSubmit={(e) => void submit(e)} className="flex flex-wrap items-end gap-2">
        <label className="block">
          Name
          <input className={field} required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block">
          Role
          <select className={field} value={role} onChange={(e) => setRole(e.target.value)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={busy} className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50">
          Create key
        </button>
      </form>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}
