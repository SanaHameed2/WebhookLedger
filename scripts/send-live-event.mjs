// Sends one signed test event to the deployed API.
// Usage: node scripts/send-live-event.mjs <sourceId> <signingSecret>
import { createHmac, randomUUID } from "node:crypto";
import process from "node:process";

const API = "https://webhookledger.onrender.com";
const [sourceId, secret] = process.argv.slice(2);
const out = (s) => process.stdout.write(s + "\n");

if (!sourceId || !secret) {
  out("Usage: node scripts/send-live-event.mjs <sourceId> <signingSecret>");
  process.exit(1);
}

const body = JSON.stringify({ type: "invoice.paid", data: { id: "live_1" } });
const ts = String(Math.floor(Date.now() / 1000));
const key = "live_" + randomUUID();
const sig = createHmac("sha256", secret).update(`${ts}.${key}.`).update(body).digest("hex");

const res = await globalThis.fetch(`${API}/api/v1/ingest/${sourceId}`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-ledger-timestamp": ts,
    "idempotency-key": key,
    "x-ledger-signature": `v1=${sig}`,
  },
  body,
});
out(`ingest answered ${res.status}: ${await res.text()}`);
