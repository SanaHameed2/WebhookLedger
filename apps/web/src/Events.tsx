import { useCallback, useEffect, useRef, useState } from "react";
import { listEvents } from "./api";
import type { EventRow } from "./api";
import { EventDetail } from "./EventDetail";

const STATUSES = ["received", "queued", "processing", "retrying", "delivered", "dead"];

export function Events({ workspaceId }: { workspaceId: string }) {
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<EventRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const latest = useRef(0);
  const [openId, setOpenId] = useState("");

  const updateRow = useCallback((eventId: string, newStatus: string, attemptCount: number) => {
    setRows((old) => old.map((r) => (r.id === eventId ? { ...r, status: newStatus, attempt_count: attemptCount } : r)));
  }, []);

  // `after` is null for the first page, or the cursor of the next page.
  const load = useCallback(
    async (after: string | null) => {
      const id = ++latest.current;
      setBusy(true);
      setError("");
      if (!after) {
        setRows([]);
        setCursor(null);
      }
      try {
        const page = await listEvents(workspaceId, status, after);
        if (id !== latest.current) return; // a newer request replaced this one
        setRows((old) => (after ? [...old, ...page.data] : page.data));
        setCursor(page.meta.next_cursor);
      } catch (err) {
        if (id === latest.current) setError(err instanceof Error ? err.message : "Could not load events");
      } finally {
        if (id === latest.current) setBusy(false);
      }
    },
    [workspaceId, status],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">Events</h2>
      <label>
        Status
        <select
          className="ml-2 rounded border border-slate-300 bg-white px-2 py-1"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">All</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="ml-4 underline" onClick={() => void load(null)}>
        Refresh
      </button>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      <ul className="divide-y divide-slate-200">
        {rows.map((r) => (
          <li key={r.id} className="py-2">
            <strong>{r.event_type}</strong> · {r.status} · attempts: {r.attempt_count}
            {r.last_error_class && <span className="text-red-700"> · {r.last_error_class}</span>}
            <div className="text-slate-500">{r.received_at.replace(/\.\d+/, "")}</div>
            <button type="button" className="underline" onClick={() => setOpenId(openId === r.id ? "" : r.id)}>
              {openId === r.id ? "Hide details" : "Details"}
            </button>
            {openId === r.id && <EventDetail workspaceId={workspaceId} eventId={r.id} onLoaded={updateRow} />}
          </li>
        ))}
      </ul>
      {busy && <p>Loading...</p>}
      {!busy && !error && rows.length === 0 && <p>No events found.</p>}
      {!busy && cursor && (
        <button type="button" className="underline" onClick={() => void load(cursor)}>
          Load more
        </button>
      )}
    </section>
  );
}
