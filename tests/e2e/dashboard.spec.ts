import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

const API = "http://localhost:3000";

test("register, create workspace and source, then ingest a signed event", async ({ page, request }) => {
  const email = `e2e-${Date.now()}@example.com`;
  const password = "e2e-password-123";

  // 1. Create an account from the login screen.
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Name").fill("E2E");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();

  // 2. Create a workspace.
  await page.getByLabel("New workspace name").fill("E2E Shop");
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("combobox", { name: "Workspace" })).toContainText("E2E Shop");

  // 3. Create a source. In development, local destinations are allowed (ALLOW_DEV_DESTINATIONS=true).
  await page.getByLabel("Source name").fill(`e2e-source-${Date.now()}`);
  await page.getByLabel("Destination URL").fill("http://localhost:4000/hook");
  await page.getByRole("button", { name: "Create source" }).click();

  // The signing secret is shown once, in the yellow box. Read it from the page.
  const secretLine = page.getByText(/^Secret: whsec_/);
  await expect(secretLine).toBeVisible();
  const secret = ((await secretLine.textContent()) ?? "").replace("Secret: ", "").trim();
  const sourceId = ((await page.getByText(/^Source ID: /).textContent()) ?? "").replace("Source ID: ", "").trim();
  expect(secret.startsWith("whsec_")).toBe(true);
  expect(sourceId.length).toBeGreaterThan(10);

  // 4. Send a signed event straight to the API, the same way a real sender would.
  const body = JSON.stringify({ type: "invoice.paid", data: { id: "e2e_1" } });
  const ts = String(Math.floor(Date.now() / 1000));
  const key = "e2e_" + randomUUID();
  const sig = createHmac("sha256", secret).update(`${ts}.${key}.`).update(body).digest("hex");
  const res = await request.post(`${API}/api/v1/ingest/${sourceId}`, {
    headers: {
      "content-type": "application/json",
      "x-ledger-timestamp": ts,
      "idempotency-key": key,
      "x-ledger-signature": `v1=${sig}`,
    },
    data: body,
  });
  expect(res.status()).toBe(202);

  // 5. The event appears in the dashboard list.
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByText(/invoice\.paid · (received|queued|processing|retrying|delivered|dead)/).first()).toBeVisible();
});
