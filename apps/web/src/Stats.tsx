import { useCallback, useEffect, useRef, useState } from "react";
import { getStats } from "./api";
import type { Stats as StatsData } from "./api";

export function Stats({ workspaceId }: { workspaceId: string }) {
  const [range, setRange] = useState("24h");
  const [stats, setStats] = useState<StatsData | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setError("");
    try {
      const data = await getStats(workspaceId, range);
      if (id === latest.current) setStats(data);
    } catch (err) {
      if (id !== latest.current) return;
      setStats(null);
      setError(err instanceof Error ? err.message : "Could not load stats");
    }
  }, [workspaceId, range]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const cards = stats
    ? [
        { label: "Delivered", value: stats.by_status["delivered"] ?? 0 },
        { label: "Pending", value: stats.pending },
        { label: "Dead", value: stats.dead },
      ]
    : [];

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">Stats</h2>
      <select
        aria-label="Time range"
        className="rounded border border-slate-300 bg-white px-2 py-1"
        value={range}
        onChange={(e) => setRange(e.target.value)}
      >
        <option value="24h">Last 24 hours</option>
        <option value="7d">Last 7 days</option>
      </select>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      <div className="grid grid-cols-3 gap-3">
        {cards.map((c) => (
          <div key={c.label} className="rounded border border-slate-200 bg-white p-3">
            <div className="text-slate-500">{c.label}</div>
            <div className="text-2xl font-semibold">{c.value}</div>
          </div>
        ))}
      </div>
    </section>
  );
}
