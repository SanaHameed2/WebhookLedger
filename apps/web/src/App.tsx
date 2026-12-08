import { useEffect, useState } from "react";
import { HealthResponse } from "@wl/shared";

type State =
  | { kind: "loading" }
  | { kind: "ok"; health: HealthResponse }
  | { kind: "unreachable" };

/**
 * M1 shell: the only thing it shows is the real API readiness state.
 * Auth, workspaces and the operations views are built in M2 and M5.
 */
export function App() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const ctrl = new AbortController();
    const poll = async () => {
      try {
        const res = await fetch("/readyz", { signal: ctrl.signal });
        const parsed = HealthResponse.safeParse(await res.json());
        setState(parsed.success ? { kind: "ok", health: parsed.data } : { kind: "unreachable" });
      } catch {
        if (!ctrl.signal.aborted) setState({ kind: "unreachable" });
      }
    };
    void poll();
    const id = setInterval(() => void poll(), 5_000);
    return () => {
      ctrl.abort();
      clearInterval(id);
    };
  }, []);

  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-xl font-semibold">WebhookLedger</h1>
      <p className="mt-1 text-sm text-slate-600">Event ingestion, delivery, retry and replay.</p>

      <section aria-label="System status" className="mt-8 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-medium text-slate-700">System status</h2>
        {state.kind === "loading" && <p className="mt-2 text-sm text-slate-500">Checking…</p>}
        {state.kind === "unreachable" && (
          <p role="alert" className="mt-2 text-sm text-red-700">API unreachable.</p>
        )}
        {state.kind === "ok" && (
          <ul className="mt-2 space-y-1 text-sm">
            <li>
              API: <strong>{state.health.status}</strong>
            </li>
            {Object.entries(state.health.checks ?? {}).map(([name, v]) => (
              <li key={name} className={v === "ok" ? "text-slate-700" : "text-red-700"}>
                {name}: {v}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
