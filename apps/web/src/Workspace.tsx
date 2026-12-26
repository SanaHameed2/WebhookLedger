import { useState } from "react";
import type { FormEvent } from "react";
import { createWorkspace } from "./api";

const toSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");

export function CreateWorkspace({ onDone }: { onDone: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await createWorkspace(name.trim(), toSlug(name));
      setName("");
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-2">
      <label className="block">
        New workspace name
        <input
          className="mt-1 w-full rounded border border-slate-300 bg-white px-3 py-2"
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {name && <p className="text-slate-500">Slug: {toSlug(name)}</p>}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy} className="rounded bg-slate-900 px-4 py-2 text-white disabled:opacity-50">
        Create workspace
      </button>
    </form>
  );
}
