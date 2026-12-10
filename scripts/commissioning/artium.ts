import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { z } from "zod";
import { CommissioningError, type ArtiumConfig, type AxiCliResult, type AxiCliRunOptions, type AxiCliRunner } from "./harness.ts";
import { isHostedWrite } from "./hosted.ts";

export type ArtiumSessionName = "primary" | "readOnlyToken" | "readGrant";

export type ArtiumTarget = { readonly session?: ArtiumSessionName; readonly instance?: string };

export type ArtiumDispatcher = {
  readonly runAxi: AxiCliRunner;
  readonly secrets: readonly string[];
  run(args: readonly string[], runOptions?: AxiCliRunOptions, target?: ArtiumTarget): Promise<AxiCliResult>;
  client(args: readonly string[]): Promise<AxiCliResult>;
  close(): Promise<void>;
};

type Session = { readonly home: string; readonly env: NodeJS.ProcessEnv; calls: number };

const CLIENT_ENTRY_PATH = fileURLToPath(import.meta.resolve("@knowttl/artium-axi/bin/artium-axi.mjs"));
const INHERITED_EXCLUDED = /^(?:ARTIUM_AXI_|HA_AXI_|XDG_|APPDATA$|LOCALAPPDATA$|USERPROFILE$|HOME$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$)/i;
const errorSchema = z.object({ error: z.object({ code: z.string() }) });

function spawnClient(env: NodeJS.ProcessEnv, args: readonly string[], input?: string): Promise<AxiCliResult> {
  return new Promise<AxiCliResult>((resolve, reject) => {
    const child = spawn(process.execPath, [CLIENT_ENTRY_PATH, ...args], { stdio: "pipe", env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

function errorCode(stdout: string): string | undefined {
  try {
    const parsed = errorSchema.safeParse(decode(stdout));
    return parsed.success ? parsed.data.error.code : undefined;
  } catch {
    return undefined;
  }
}

function readCredential(path: string, url: string): string {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new CommissioningError("UNAUTHENTICATED_REQUEST_REFUSED", `Refused to dispatch through Artium at ${url}: the configured credential file could not be read`);
  }
  const credential = raw.trim();
  if (credential.length === 0) {
    throw new CommissioningError("UNAUTHENTICATED_REQUEST_REFUSED", `Refused to dispatch through Artium at ${url}: the configured credential file is empty`);
  }
  return credential;
}

function hostedArgs(session: Session, args: readonly string[], runOptions?: AxiCliRunOptions): readonly string[] {
  const stdinIndex = args.indexOf("--stdin");
  if (stdinIndex < 0) return args;
  if (runOptions?.input === undefined) {
    throw new CommissioningError("INVALID_CONFIG", `Refused Artium dispatch of ha-axi ${args.join(" ")}: --stdin needs input, and Artium forwards no stdin`);
  }
  session.calls += 1;
  const dir = join(session.home, "calls", String(session.calls));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, args[0] === "api" ? "body.json" : "payload.json");
  writeFileSync(file, runOptions.input, { mode: 0o600 });
  return [...args.slice(0, stdinIndex), args[0] === "api" ? "--body-file" : "--payload-file", file, ...args.slice(stdinIndex + 1)];
}

export async function openArtiumDispatcher(config: ArtiumConfig, env: NodeJS.ProcessEnv = process.env): Promise<ArtiumDispatcher> {
  const credentials: [ArtiumSessionName, string][] = [["primary", readCredential(config.credentialFile, config.url)]];
  if (config.readOnlyCredentialFile !== undefined) credentials.push(["readOnlyToken", readCredential(config.readOnlyCredentialFile, config.url)]);
  if (config.readGrantCredentialFile !== undefined) credentials.push(["readGrant", readCredential(config.readGrantCredentialFile, config.url)]);
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => !INHERITED_EXCLUDED.test(key)));
  const sessions = new Map<ArtiumSessionName, Session>();

  const close = async (): Promise<void> => {
    for (const session of sessions.values()) {
      try {
        await spawnClient(session.env, ["logout"]);
      } finally {
        rmSync(session.home, { recursive: true, force: true });
      }
    }
    sessions.clear();
  };

  try {
    for (const [name, credential] of credentials) {
      const home = mkdtempSync(join(tmpdir(), "ha-axi-commissioning-artium-"));
      const session: Session = {
        home,
        env: {
          ...inherited,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          ARTIUM_AXI_URL: config.url,
          ...(config.caFile === undefined ? {} : { ARTIUM_AXI_CA_FILE: config.caFile }),
        },
        calls: 0,
      };
      sessions.set(name, session);
      const login = await spawnClient(session.env, ["login", "--token-stdin"], credential);
      if (login.code !== 0) {
        const code = errorCode(login.stdout);
        throw new CommissioningError(
          "UPSTREAM_ERROR",
          `Artium sign-in for the ${name} credential exited ${String(login.code)}${code === undefined ? "" : ` (${code})`}`,
          undefined,
          code,
        );
      }
    }
  } catch (error) {
    await close();
    throw error;
  }

  const run = async (args: readonly string[], runOptions?: AxiCliRunOptions, target?: ArtiumTarget): Promise<AxiCliResult> => {
    const session = sessions.get(target?.session ?? "primary");
    if (session === undefined) {
      throw new CommissioningError("INVALID_CONFIG", `No Artium credential is configured for the ${target?.session ?? "primary"} session`);
    }
    if (runOptions?.readOnly === true && isHostedWrite(args)) {
      throw new CommissioningError(
        "INVALID_CONFIG",
        `Refused Artium dispatch of ha-axi ${args.slice(0, 3).join(" ")}: Artium cannot run a write under the local read-only switch; the ART refusal cases cover hosted read-only refusals`,
      );
    }
    const instance = target?.instance ?? config.instance;
    const forwarded = hostedArgs(session, args, runOptions);
    try {
      return await spawnClient(session.env, [...(instance === undefined ? [] : ["--instance", instance]), "ha-axi", ...forwarded]);
    } finally {
      rmSync(join(session.home, "calls"), { recursive: true, force: true });
    }
  };

  const client = (args: readonly string[]): Promise<AxiCliResult> => {
    const session = sessions.get("primary");
    if (session === undefined) throw new CommissioningError("INVALID_CONFIG", "The Artium session is closed");
    return spawnClient(session.env, args);
  };

  return {
    runAxi: (args, runOptions) => run(args, runOptions),
    secrets: credentials.map(([, credential]) => credential),
    run,
    client,
    close,
  };
}
