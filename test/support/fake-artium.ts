import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { grantIdSchema } from "../../src/core/registry/types.ts";
import { classifyRest, classifyWs } from "../../src/features/raw/classify.ts";
import { testCertificates, type FakeHa } from "./fake-ha.ts";
import { isolatedEnv, runCli } from "./run.ts";

export type ArtiumScope = "full" | "readOnlyToken" | "readGrant";
export type ArtiumRequest = { readonly method: string; readonly path: string; readonly authorization: string; readonly body: string };
export type ArtiumRun = { readonly args: readonly string[]; readonly scope: ArtiumScope; readonly instance?: string; readonly write: boolean; readonly files: readonly string[] };
export type FakeArtium = {
  readonly url: string;
  readonly caFile: string;
  readonly requests: ArtiumRequest[];
  readonly runs: ArtiumRun[];
  readonly revoked: string[];
  close(): Promise<void>;
};
type Options = {
  readonly ha: FakeHa;
  readonly haToken: string;
  readonly credentials: Readonly<Record<string, ArtiumScope>>;
  readonly toolVersion: string;
  readonly readOnlyInstances?: readonly string[];
};

const runBody = z.strictObject({
  args: z.array(z.string()),
  instance: z.string().optional(),
  files: z.array(z.strictObject({ name: z.string(), size: z.number(), contentBase64: z.string() })).optional(),
});
const delegatedBody = z.strictObject({ token: z.string() });

function isWrite(args: readonly string[]): boolean {
  if (args.includes("--execute")) return true;
  try {
    if (args[0] === "api") return classifyRest((args[1] ?? "").toUpperCase(), args[2] ?? "", args.includes("--body-file"), true).kind === "write";
    if (args[0] === "ws") return classifyWs(args[1] ?? "", {}, { hosted: true, showSecrets: undefined }).kind === "write";
  } catch {
    return true;
  }
  return false;
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "x-artium-request-id": randomUUID() });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

function refuse(response: ServerResponse, status: number, code: string): void {
  send(response, status, { error: { code, source: "artium-axi", message: `Fake Artium refused the request (${code}).`, next: "Check the fake configuration.", requestId: randomUUID() } });
}

export async function startFakeArtium(options: Options): Promise<FakeArtium> {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-fake-artium-"));
  const requests: ArtiumRequest[] = [];
  const runs: ArtiumRun[] = [];
  const revoked: string[] = [];
  const access = new Map<string, ArtiumScope>();
  const refresh = new Map<string, ArtiumScope>();

  const execute = async (args: readonly string[], write: boolean, files: readonly { name: string; contentBase64: string }[]): Promise<unknown> => {
    const call = mkdtempSync(join(dir, "call-"));
    const home = join(call, "home");
    const configDir = join(home, ".config", "ha-axi");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const profile = { origin: options.ha.origin, token: { env: "HA_AXI_TOKEN" }, writes: { allowWrites: true, operations: [...grantIdSchema.options] } };
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "managed", profiles: { managed: profile } }), { mode: 0o600 });
    const staged = new Map<string, string>();
    for (const file of files) {
      const path = join(call, basename(file.name));
      writeFileSync(path, Buffer.from(file.contentBase64, "base64"), { mode: 0o600 });
      staged.set(file.name, path);
    }
    const started = Date.now();
    const result = await runCli(
      args.map((arg) => staged.get(arg) ?? arg),
      isolatedEnv(home, { HA_AXI_TOKEN: options.haToken, NODE_EXTRA_CA_CERTS: options.ha.caFile, ...(write ? {} : { HA_AXI_READ_ONLY: "true" }) }),
    );
    rmSync(call, { recursive: true, force: true });
    return {
      source: "ha-axi",
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.code ?? 1,
      durationMs: Date.now() - started,
      outputBytes: { stdout: Buffer.byteLength(result.stdout), stderr: Buffer.byteLength(result.stderr) },
      truncated: { stdout: false, stderr: false },
    };
  };

  const route = async (request: IncomingMessage, body: string, response: ServerResponse): Promise<void> => {
    const path = new URL(request.url ?? "/", "https://fake").pathname;
    const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    if (request.method === "POST" && path === "/v1/auth/delegated") {
      const parsed = delegatedBody.safeParse(JSON.parse(body));
      const scope = parsed.success ? options.credentials[parsed.data.token] : undefined;
      if (scope === undefined) {
        refuse(response, 401, "TOKEN_INVALID");
        return;
      }
      const accessToken = `fake-access-${randomUUID()}`;
      const refreshToken = `fake-refresh-${randomUUID()}`;
      access.set(accessToken, scope);
      refresh.set(refreshToken, scope);
      const now = Date.now();
      send(response, 200, { status: "authenticated", accessToken, refreshToken, accessExpiresAt: now + 3_600_000, familyExpiresAt: now + 86_400_000 });
      return;
    }
    if (request.method === "POST" && path === "/v1/auth/logout") {
      if (refresh.delete(bearer)) revoked.push(bearer);
      send(response, 204);
      return;
    }
    const scope = access.get(bearer);
    if (scope === undefined) {
      refuse(response, 401, "TOKEN_INVALID");
      return;
    }
    if (request.method === "GET" && path === "/v1/tools") {
      const instances = [{ name: "home", description: "Fake home", status: "ok", readOnly: false }];
      send(response, 200, { tools: [{ name: "ha-axi", version: options.toolVersion, readOnly: false, status: "ok", instances }] });
      return;
    }
    if (request.method === "POST" && path === "/v1/tools/ha-axi/run") {
      const parsed = runBody.parse(JSON.parse(body));
      const write = isWrite(parsed.args);
      runs.push({ args: parsed.args, scope, write, files: (parsed.files ?? []).map((file) => file.name), ...(parsed.instance === undefined ? {} : { instance: parsed.instance }) });
      if (write && scope !== "full") {
        refuse(response, 403, "DELEGATED_SCOPE_DENIED");
        return;
      }
      if (write && parsed.instance !== undefined && (options.readOnlyInstances ?? []).includes(parsed.instance)) {
        refuse(response, 400, "FLAG_BLOCKED");
        return;
      }
      send(response, 200, await execute(parsed.args, write, parsed.files ?? []));
      return;
    }
    refuse(response, 400, "INVALID_INPUT");
  };

  const { key, cert, caFile } = testCertificates(dir);
  const server: Server = createServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: request.method ?? "", path: request.url ?? "", authorization: request.headers.authorization ?? "", body });
      route(request, body, response).catch(() => {
        refuse(response, 500, "INTERNAL_ERROR");
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `https://127.0.0.1:${String(port)}`,
    caFile,
    requests,
    runs,
    revoked,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
