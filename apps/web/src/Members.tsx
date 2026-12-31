import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { addMember, changeMemberRole, listMembers, removeMember } from "./api";
import type { Member } from "./api";

const ROLES = ["admin", "operator", "viewer"];
const field = "mt-1 rounded border border-slate-300 bg-white px-2 py-1";

export function Members({ workspaceId }: { workspaceId: string }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("viewer");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setMembers(await listMembers(workspaceId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load members");
    }
  }, [workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await addMember(workspaceId, email.trim(), role);
      setEmail("");
    });
  };

  const remove = (m: Member) => {
    if (!window.confirm(`Remove ${m.email} from this workspace?`)) return;
    void run(() => removeMember(workspaceId, m.user_id));
  };

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">Members</h2>
      <p className="text-slate-500">Only existing users can be added, by their email address.</p>
      <ul className="divide-y divide-slate-200">
        {members.map((m) => (
          <li key={m.user_id} className="flex flex-wrap items-center gap-3 py-2">
            <span className="flex-1">
              {m.email}
              {m.display_name && <span className="text-slate-500"> ({m.display_name})</span>}
            </span>
            <select
              aria-label={`Role for ${m.email}`}
              className={field}
              disabled={busy}
              value={m.role}
              onChange={(e) => void run(() => changeMemberRole(workspaceId, m.user_id, e.target.value))}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <button type="button" disabled={busy} className="text-red-700 underline" onClick={() => remove(m)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <label className="block">
          Email
          <input className={field} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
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
          Add member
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
