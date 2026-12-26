import { useState } from "react";
import type { FormEvent } from "react";
import { login, register } from "./api";

const field = "mt-1 w-full rounded border border-slate-300 bg-white px-3 py-2 text-sm";

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (mode === "login") await login(email, password);
      else await register(email, password, name.trim());
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-8 space-y-4">
      {mode === "register" && (
        <label className="block text-sm">
          Name
          <input className={field} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      )}
      <label className="block text-sm">
        Email
        <input className={field} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label className="block text-sm">
        Password
        <input className={field} type="password" required minLength={mode === "register" ? 12 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy} className="rounded bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-50">
        {mode === "login" ? "Log in" : "Create account"}
      </button>
      <button
        type="button"
        className="ml-4 text-sm underline"
        onClick={() => {
          setMode(mode === "login" ? "register" : "login");
          setError("");
        }}
      >
        {mode === "login" ? "Create an account" : "I already have an account"}
      </button>
    </form>
  );
}
