import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createHttpDeliverer } from "./http.js";

describe("createHttpDeliverer", () => {
  it("does not follow redirects", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      req.resume();
      res.writeHead(302, { location: "/internal" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const deliverer = createHttpDeliverer({ allowPrivateNetworks: true });

    try {
      const result = await deliverer.deliver({
        url: `http://127.0.0.1:${port}/hook`,
        headers: { "content-type": "application/json" },
        body: "{}",
        timeoutMs: 5_000,
      });

      expect(result.outcome).toBe("http_error");
      expect(result.httpStatus).toBe(302);
      expect(paths).toEqual(["/hook"]); // the redirect target was never requested
    } finally {
      await deliverer.close();
      server.close();
    }
  });
});
