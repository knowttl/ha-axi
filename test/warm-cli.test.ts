import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testCertificates } from "./support/fake-ha.ts";
import { isolatedEnv, runCli as spawnCli, writeProfile } from "./support/run.ts";
import { virtualClock } from "./support/virtual-clock.ts";
import { warmCli } from "./support/warm-cli.ts";

const { runCli, startFakeHa } = warmCli();
const SECRET = "CANARY_WARM_SECRET_4471";
const step = (...extra: readonly string[]) => ["integrations", "flows", "step", "flow_1", ...extra];

describe("warm CLI worker", () => {
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ha-axi-warm-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("gives each command only its own environment, home, stdin and redactions, as a fresh process does", async () => {
    const ha = await startFakeHa({ token: "fake-token", routes: {} });
    try {
      const other = join(home, "other");
      writeProfile(home, ha.origin, { allowWrites: true, operations: ["integrations.flow"] });
      const base = { NODE_EXTRA_CA_CERTS: ha.caFile };
      const first = isolatedEnv(home, { ...base, HA_AXI_TOKEN: "fake-token", MY_SECRET: SECRET });
      const seeded = await runCli(step("--stdin", "--secret-env", "pin=MY_SECRET"), first, '{"host":"first-host"}');
      expect(seeded.code, seeded.stdout).toBe(0);
      expect(seeded.stdout).toContain("first-host");

      const noSecret = isolatedEnv(home, { ...base, HA_AXI_TOKEN: "fake-token" });
      const cases = [
        { args: step("--secret-env", "pin=MY_SECRET"), env: noSecret, code: 2, text: "INVALID_ARGUMENT" },
        { args: step("--stdin"), env: noSecret, code: 2, text: "INVALID_ARGUMENT" },
        { args: ["integrations", "list"], env: isolatedEnv(other, { ...base, HA_AXI_TOKEN: "fake-token" }), code: 2, text: "PROFILE_REQUIRED" },
        { args: ["integrations", "list"], env: isolatedEnv(home, base), code: 3, text: "AUTH_REQUIRED" },
        { args: step("--stdin"), env: noSecret, input: JSON.stringify({ note: SECRET }), code: 0, text: SECRET },
      ];
      for (const { args, env, input, code, text } of cases) {
        const warm = await runCli(args, env, input);
        const fresh = await spawnCli(args, env, input);
        expect([warm.code, fresh.code]).toEqual([code, code]);
        expect(warm.stdout).toContain(text);
        expect(fresh.stdout).toContain(text);
      }
    } finally {
      await ha.close();
    }
  });

  it("refuses startup settings the worker cannot change", async () => {
    const env = isolatedEnv(home);
    await expect(runCli(["--version"], { ...env, NODE_EXTRA_CA_CERTS: "/other/ca.pem" })).rejects.toThrow("NODE_EXTRA_CA_CERTS");
    await expect(runCli(["--version"], env)).rejects.toThrow("NODE_EXTRA_CA_CERTS");
    const ha = await startFakeHa({ token: "fake-token", routes: {} });
    try {
      await expect(runCli(["--version"], isolatedEnv(home, { NODE_EXTRA_CA_CERTS: ha.caFile, ...virtualClock(home).env }))).rejects.toThrow("NODE_OPTIONS");
    } finally {
      await ha.close();
    }
  });

  it("uses certificates that stay valid when the host clock is stepped back", () => {
    const { cert, caFile } = testCertificates(home);
    const steppedBack = Date.now() - 60_000;
    for (const pem of [cert, readFileSync(caFile, "utf8")]) {
      expect(new X509Certificate(pem).validFromDate.getTime()).toBeLessThan(steppedBack);
    }
  });
});
