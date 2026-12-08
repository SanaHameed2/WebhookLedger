import http from "node:http";

export type Check = () => Promise<void>;

/**
 * Tiny health server so orchestrators can probe the worker (it serves no business HTTP).
 * Queue/delivery metrics are added in M7.
 */
export function createHealthServer(checks: Record<string, Check>, timeoutMs = 2_000): http.Server {
  return http.createServer((req, res) => {
    void (async () => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
        return;
      }
      if (req.url === "/readyz") {
        const results: Record<string, "ok" | "fail"> = {};
        await Promise.all(
          Object.entries(checks).map(async ([name, check]) => {
            try {
              await Promise.race([
                check(),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs).unref()),
              ]);
              results[name] = "ok";
            } catch {
              results[name] = "fail";
            }
          }),
        );
        const ok = Object.values(results).every((v) => v === "ok");
        res
          .writeHead(ok ? 200 : 503, { "content-type": "application/json" })
          .end(JSON.stringify({ status: ok ? "ok" : "degraded", checks: results }));
        return;
      }
      res.writeHead(404).end();
    })();
  });
}
