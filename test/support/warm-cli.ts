import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { type FakeHa, type FakeHaOptions, startFakeHa, testCertificates } from "./fake-ha.ts";
import { type CliPool, type Run, startCliPool } from "./run.ts";

export type WarmCli = {
  readonly runCli: (args: readonly string[], env: NodeJS.ProcessEnv, input?: string) => Promise<Run>;
  readonly startFakeHa: (options: FakeHaOptions) => Promise<FakeHa>;
};

export function warmCli(): WarmCli {
  let dir = "";
  let started: { readonly certificates: ReturnType<typeof testCertificates>; readonly pool: CliPool } | undefined;
  const ready = (): NonNullable<typeof started> => {
    if (started === undefined) throw new Error("the warm CLI is only available inside a test");
    return started;
  };
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ha-axi-warm-cli-"));
    const certificates = testCertificates(dir);
    started = { certificates, pool: await startCliPool({ ...process.env, NODE_EXTRA_CA_CERTS: certificates.caFile }) };
  });
  afterAll(async () => {
    await started?.pool.close();
    started = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    runCli: (args, env, input) => ready().pool.run(args, env, input),
    startFakeHa: (options) => startFakeHa({ ...options, certificates: ready().certificates }),
  };
}
