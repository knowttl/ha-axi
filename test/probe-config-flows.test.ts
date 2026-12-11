import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OPT_IN_FLAG,
  ProbeOriginError,
  assertDisposableOrigin,
  parseDockerLoopbackPort,
  parseProbeArgs,
  runDisposableProbe,
} from "../scripts/probe-config-flows.ts";

const PROBE_SCRIPT = resolve("scripts/probe-config-flows.ts");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runProbeSubprocess(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [PROBE_SCRIPT, ...args], {
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("probe-config-flows origin refusal and harness safety", () => {
  it("refuses to run without the explicit opt-in flag", async () => {
    const res = await runProbeSubprocess([]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(OPT_IN_FLAG);
  });

  it.each([
    ["--origin", "https://ha.example.com:8123"],
    ["--origin", "http://192.168.1.50:8123"],
    ["--origin", "http://127.0.0.1:8123"],
    ["--origin=http://127.0.0.1:8123"],
    ["--url", "https://ha.example.com:8123"],
    ["--host", "192.168.1.50"],
    ["--profile", "home"],
    ["--config", "/tmp/other.json"],
  ])("refuses caller-supplied target flag %s", async (...extraArgs) => {
    expect(() => parseProbeArgs([OPT_IN_FLAG, ...extraArgs])).toThrow(ProbeOriginError);
    const res = await runProbeSubprocess([OPT_IN_FLAG, ...extraArgs]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Refusing");
  });

  it.each([
    "https://ha.example.com:8123",
    "http://192.168.1.50:8123",
    "http://localhost:41234",
    "http://0.0.0.0:41234",
    "http://[::1]:41234",
    "https://127.0.0.1:41234",
    "http://127.0.0.1:8123",
    "http://user:pass@127.0.0.1:41234",
    "not-a-url",
  ])("assertDisposableOrigin refuses non-matching origin %s", (candidate) => {
    expect(() => assertDisposableOrigin(candidate, "http://127.0.0.1:41234")).toThrow(ProbeOriginError);
  });

  it("assertDisposableOrigin accepts the exact disposable loopback container origin", () => {
    const url = assertDisposableOrigin("http://127.0.0.1:41234/api/ha_axi_probe/callback/abc", "http://127.0.0.1:41234");
    expect(url.origin).toBe("http://127.0.0.1:41234");
    expect(url.pathname).toBe("/api/ha_axi_probe/callback/abc");
  });

  it.each([
    "0.0.0.0:41234\n",
    "[::]:41234\n",
    "127.0.0.1:41234\n0.0.0.0:41234\n",
    "192.168.1.10:41234\n",
    "",
  ])("parseDockerLoopbackPort refuses non-loopback docker port output %j", (portOutput) => {
    expect(() => parseDockerLoopbackPort(portOutput)).toThrow(ProbeOriginError);
  });

  it("refuses a container bound to 0.0.0.0 and removes it during cleanup", async () => {
    const dir = makeTempDir("ha-axi-stub-docker-");
    const logPath = join(dir, "docker.log");
    const stubDocker = join(dir, "docker");
    writeFileSync(
      stubDocker,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${logPath}"`,
        'case "$1" in',
        '  run) echo "fake-container-bad-bind" ;;',
        '  port) echo "0.0.0.0:49152" ;;',
        '  rm) exit 0 ;;',
        '  *) exit 1 ;;',
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(stubDocker, 0o755);

    await expect(runDisposableProbe({ dockerBin: stubDocker, skipLiveChecks: true })).rejects.toThrow(
      ProbeOriginError,
    );

    const logLines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(logLines.some((line) => line.startsWith("run ") && line.includes("127.0.0.1:0:8123"))).toBe(true);
    expect(logLines).toContain("rm -f fake-container-bad-bind");
  });

  it("removes the container and temp directory when terminated by SIGTERM mid-run", async () => {
    const dir = makeTempDir("ha-axi-sigterm-docker-");
    const logPath = join(dir, "docker.log");
    const readyPath = join(dir, "ready.txt");
    const mountPathFile = join(dir, "mount.txt");
    const stubDocker = join(dir, "docker");
    writeFileSync(
      stubDocker,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${logPath}"`,
        'case "$1" in',
        "  run)",
        '    for arg in "$@"; do',
        '      case "$arg" in',
        `        *:/config) printf '%s' "$arg" > "${mountPathFile}" ;;`,
        "      esac",
        "    done",
        '    echo "fake-container-sigterm"',
        "    ;;",
        "  port)",
        `    echo "ready" > "${readyPath}"`,
        '    echo "127.0.0.1:1"',
        "    ;;",
        "  rm) exit 0 ;;",
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(stubDocker, 0o755);

    const child = spawn(process.execPath, [PROBE_SCRIPT, OPT_IN_FLAG], {
      env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}` },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const waitReady = async (): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error("Stub docker port was not reached in time");
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitReady();
    child.kill("SIGTERM");

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("close", resolveExit);
    });

    expect(exitCode).toBe(143);
    const logLines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(logLines).toContain("rm -f fake-container-sigterm");
    const mountedConfig = readFileSync(mountPathFile, "utf8").replace(/:\/config$/, "");
    expect(mountedConfig.length).toBeGreaterThan(0);
    expect(existsSync(mountedConfig)).toBe(false);
  });
});
