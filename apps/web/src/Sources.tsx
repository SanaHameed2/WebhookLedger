import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createSource, deleteSource, listSources, rotateSecret, setSourceStatus } from "./api";
import type { Source } from "./api";

const field = "mt-1 w-full rounded border border-slate-300 bg-white px-3 py-2";

export function Sources({ workspaceId }: { workspaceId: string }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [created, setCreated] = useState<{ id: string; signing_secret: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSources(await listSources(workspaceId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load sources");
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
      setCreated(await createSource(workspaceId, name.trim(), url.trim()));
      setName("");
      setUrl("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create source");
    } finally {
      setBusy(false);
    }
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const toggle = (s: Source) =>
    run(() => setSourceStatus(workspaceId, s.id, s.status === "active" ? "paused" : "active"));

  const rotate = (s: Source) => {
    if (!window.confirm(`Create a new secret for "${s.name}"? The old one stays valid for 24 hours.`)) return;
    void run(async () => {
      setCreated({ id: s.id, signing_secret: await rotateSecret(workspaceId, s.id) });
    });
  };

  const remove = (s: Source) => {
    if (!window.confirm(`Remove "${s.name}"? It will stop accepting events.`)) return;
    void run(async () => {
      await deleteSource(workspaceId, s.id);
      if (created?.id === s.id) setCreated(null);
    });
  };

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">Sources</h2>
      <ul className="divide-y divide-slate-200">
        {sources.map((s) => (
          <li key={s.id} className="py-2">
            <strong>{s.name}</strong> · {s.status}
            <div className="break-all text-slate-500">{s.destination_url}</div>
            <div className="break-all text-slate-500">ID: {s.id}</div>
            <div className="space-x-4">
              <button type="button" disabled={busy} className="underline" onClick={() => void toggle(s)}>
                {s.status === "active" ? "Pause" : "Resume"}
              </button>
              <button type="button" disabled={busy} className="underline" onClick={() => rotate(s)}>
                Rotate secret
              </button>
              <button type="button" disabled={busy} className="text-red-700 underline" onClick={() => remove(s)}>
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
      {created && (
        <div className="rounded border border-amber-400 bg-amber-50 p-3">
          <p>Copy this signing secret now. It is shown only once.</p>
          <p className="break-all font-mono">Source ID: {created.id}</p>
          <p className="break-all font-mono">Secret: {created.signing_secret}</p>
        </div>
      )}
      <form onSubmit={(e) => void submit(e)} className="space-y-2">
        <label className="block">
          Source name
          <input className={field} required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block">
          Destination URL
          <input className={field} type="url" required value={url} onChange={(e) => setUrl(e.target.value)} />
        </label>
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy} className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50">
          Create source
        </button>
      </form>
    </section>
  );
}
