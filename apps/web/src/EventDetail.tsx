import { useCallback, useEffect, useState } from "react";
import { getAttempts, getEvent, replayEvent } from "./api";
import type { Attempt, EventDetailData } from "./api";

interface Props {
  workspaceId: string;
  eventId: string;
  onLoaded: (eventId: string, status: string, attemptCount: number) => void;
}

export function EventDetail({ workspaceId, eventId, onLoaded }: Props) {
  const [event, setEvent] = useState<EventDetailData | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const [e, a] = await Promise.all([getEvent(workspaceId, eventId), getAttempts(workspaceId, eventId)]);
      setEvent(e);
      setAttempts(a);
      onLoaded(eventId, e.status, a.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load the event");
    }
  }, [workspaceId, eventId, onLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  // While delivery is still in progress, check again every 3 seconds.
  const inProgress = event !== null && event.status !== "delivered" && event.status !== "dead";
  useEffect(() => {
    if (!inProgress) return;
    const timer = setInterval(() => void load(), 3_000);
    return () => clearInterval(timer);
  }, [inProgress, load]);

  const replay = async (delivered: boolean) => {
    if (delivered && !window.confirm("This event was already delivered. Send it again?")) return;
    setBusy(true);
    try {
      await replayEvent(workspaceId, eventId, delivered);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Replay failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 space-y-2 rounded border border-slate-200 bg-white p-3">
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {!event && !error && <p>Loading...</p>}
      {event && (
        <>
          <p>
            {event.source_name} → {event.destination_host} · <strong>{event.status}</strong>
          </p>
          <pre className="overflow-x-auto rounded bg-slate-100 p-2 text-xs">{JSON.stringify(event.payload, null, 2)}</pre>
          <ul>
            {attempts.map((a) => (
              <li key={a.id}>
                #{a.attempt_no} ({a.trigger}) · {a.outcome ?? "running"}
                {a.http_status !== null && ` · HTTP ${a.http_status}`}
                {a.latency_ms !== null && ` · ${a.latency_ms} ms`}
                {a.error_class && <span className="text-red-700"> · {a.error_class}</span>}
              </li>
            ))}
          </ul>
          <button type="button" className="underline" onClick={() => void load()}>
            Reload
          </button>
          {(event.status === "delivered" || event.status === "dead") && (
            <button
              type="button"
              disabled={busy}
              className="ml-4 rounded bg-slate-900 px-3 py-1 text-white disabled:opacity-50"
              onClick={() => void replay(event.status === "delivered")}
            >
              Replay
            </button>
          )}
        </>
      )}
    </div>
  );
}
