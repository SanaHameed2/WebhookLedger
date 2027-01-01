import { useCallback, useEffect, useState } from "react";
import { ApiError, getMe, logout } from "./api";
import type { Me } from "./api";
import { Login } from "./Login";
import { Events } from "./Events";
import { Sources } from "./Sources";
import { Stats } from "./Stats";
import { Members } from "./Members";
import { ApiKeys } from "./ApiKeys";
import { CreateWorkspace } from "./Workspace";

type State =
  | { kind: "loading" }
  | { kind: "signedOut" }
  | { kind: "signedIn"; me: Me }
  | { kind: "error"; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [workspaceId, setWorkspaceId] = useState("");

  const refresh = useCallback(async () => {
    try {
      const me = await getMe();
      setState({ kind: "signedIn", me });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setState({ kind: "signedOut" });
      else setState({ kind: "error", message: err instanceof Error ? err.message : "API unreachable" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signOut = async () => {
    try {
      await logout();
      setWorkspaceId("");
      setState({ kind: "signedOut" });
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : "Logout failed" });
    }
  };

  const workspaces = state.kind === "signedIn" ? state.me.workspaces : [];
  const selected = workspaces.find((w) => w.id === workspaceId) ?? workspaces[0];

  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-xl font-semibold">WebhookLedger</h1>

      {state.kind === "loading" && <p className="mt-8 text-sm">Loading...</p>}
      {state.kind === "error" && (
        <p role="alert" className="mt-8 text-sm text-red-700">
          {state.message}
        </p>
      )}
      {state.kind === "signedOut" && <Login onDone={refresh} />}

      {state.kind === "signedIn" && (
        <section className="mt-8 space-y-4 text-sm">
          <p>
            Signed in as <strong>{state.me.user.email}</strong>
            <button type="button" className="ml-4 underline" onClick={() => void signOut()}>
              Log out
            </button>
          </p>
          {selected ? (
            <label className="block">
              Workspace
              <select
                className="ml-2 rounded border border-slate-300 bg-white px-2 py-1"
                value={selected.id}
                onChange={(e) => setWorkspaceId(e.target.value)}
              >
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.role})
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>No workspace yet.</p>
          )}
          <CreateWorkspace onDone={refresh} />
          {selected && <Stats key={`stats-${selected.id}`} workspaceId={selected.id} />}
          {selected?.role === "admin" && <ApiKeys key={`keys-${selected.id}`} workspaceId={selected.id} />}
          {selected && <Members key={`members-${selected.id}`} workspaceId={selected.id} />}
          {selected && <Sources key={`sources-${selected.id}`} workspaceId={selected.id} />}
          {selected && <Events key={`events-${selected.id}`} workspaceId={selected.id} />}
        </section>
      )}
    </main>
  );
}
