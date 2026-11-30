import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runNode } from "./support/run.ts";

const server = createServer((_request, response) => response.end("loopback ok"));
let origin = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no TCP address");
  origin = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(() => {
  server.close();
});

const probe = (url: string): string =>
  `fetch(${JSON.stringify(url)}).then(async (r) => console.log("reached", await r.text()), (e) => console.log("failed", e.cause?.code))`;

describe("offline network guard", () => {
  it("refuses a non-loopback connection from a launched subprocess with NETWORK_BLOCKED", async () => {
    const result = await runNode(["-e", probe("http://192.0.2.10:8123/api/")]);
    expect(result.stdout.trim()).toBe("failed NETWORK_BLOCKED");
    expect(result.stderr).toContain("NETWORK_BLOCKED 192.0.2.10:8123");
  });

  it("lets a launched subprocess reach a loopback server", async () => {
    const result = await runNode(["-e", probe(`${origin}/`)]);
    expect(result.stdout.trim()).toBe("reached loopback ok");
  });

  it("refuses a non-loopback connection inside the test process", async () => {
    const failure: unknown = await fetch("https://192.0.2.10/").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure instanceof TypeError ? failure.cause : undefined).toMatchObject({ code: "NETWORK_BLOCKED" });
  });
});
