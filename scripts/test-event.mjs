// Local development only: starts a receiver on port 4000 and sends one signed test event.
// Usage: node scripts/test-event.mjs <sourceId> <signingSecret>
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";

const [sourceId, secret] = process.argv.slice(2);
const out = (s) => process.stdout.write(s + "\n");
if (!sourceId || !secret) {
  out("Usage: node scripts/test-event.mjs <sourceId> <signingSecret>");
  process.exit(1);
}

createServer((req, res) => {
  out(`received delivery: event ${req.headers["x-ledger-event-id"]}`);
  req.resume();
  res.writeHead(200).end("ok");
}).listen(4000, async () => {
  const body = JSON.stringify({ type: "invoice.paid", data: { id: "inv_1" } });
  const ts = String(Math.floor(Date.now() / 1000));
  const key = "test_" + randomUUID();
  const sig = createHmac("sha256", secret).update(`${ts}.${key}.`).update(body).digest("hex");
  const r = await globalThis.fetch(`http://127.0.0.1:3000/api/v1/ingest/${sourceId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-ledger-timestamp": ts,
      "idempotency-key": key,
      "x-ledger-signature": `v1=${sig}`,
    },
    body,
  });
  out(`ingest answered ${r.status}: ${await r.text()}`);
  out("Waiting for delivery. Press Ctrl+C to stop.");
});
