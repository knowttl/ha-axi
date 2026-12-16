import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

export type Recorded = { readonly method: string; readonly url: string; readonly headers: IncomingHttpHeaders; readonly body: Buffer };
export type Reply = {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly body?: Buffer;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly delayMs?: number;
  readonly until?: Promise<void>;
  readonly next?: Reply;
  readonly reset?: boolean;
  readonly handle?: (request: Recorded) => Reply;
};
export type WsReply = { readonly frames?: (id: number, message: unknown) => readonly unknown[]; readonly raw?: string | Buffer; readonly binary?: boolean; readonly drop?: boolean };
export type FakeHa = {
  readonly origin: string;
  readonly caFile: string;
  readonly requests: Recorded[];
  readonly messages: unknown[];
  requested(match: (request: Recorded) => boolean): Promise<Recorded>;
  close(): Promise<void>;
};
type Certificates = { readonly key: string; readonly cert: string; readonly caFile: string };
export type FakeHaOptions = {
  readonly token: string;
  readonly routes: Readonly<Record<string, Reply>>;
  readonly ws?: Readonly<Record<string, WsReply>>;
  readonly tls?: boolean;
  readonly certificates?: Certificates;
  readonly cloudflareBlocksAll?: boolean;
  readonly refuseWebSocketHandshake?: "unauthorized" | "stalled";
};

const fixture = (name: string): unknown => z.unknown().parse(JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", name), "utf8")));
const unauthorized = z.object({ status: z.literal(401), body: z.string() }).parse(fixture("synthetic-rest-401.json"));
const cloudflare = fixture("synthetic-cloudflare-1010.json");
const authInvalid = fixture("synthetic-ws-auth-invalid.json");
const unknownCommand = z.record(z.string(), z.unknown()).parse(fixture("ws-unknown-command.json"));
const clientFrame = z.object({ type: z.string(), id: z.number().optional(), access_token: z.string().optional() });
const HA_VERSION = "2026.11.3";
export const FAKE_BACKUP_ID = "fake_backup";
const DEFAULT_WS: Readonly<Record<string, WsReply>> = {
  "backup/generate": { frames: (id) => [{ id, type: "result", success: true, result: { backup_id: FAKE_BACKUP_ID } }] },
  "backup/info": {
    frames: (id) => [{ id, type: "result", success: true, result: { state: "idle", backups: [{ backup_id: FAKE_BACKUP_ID, agents: { "backup.local": {} } }] } }],
  },
};

export const loadFixture = fixture;

export function gate(): { readonly closed: Promise<void>; open(): void } {
  let open = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open: () => { open(); } };
}

const CERTIFICATE_MARGIN_MS = 24 * 60 * 60 * 1000;

export function testCertificates(dir: string): Certificates {
  const openssl = (args: readonly string[]): void => {
    execFileSync("openssl", [...args], { cwd: dir, stdio: "ignore" });
  };
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const stamp = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString().replace(/[-:T]|\.\d+/g, "");
  const sign = ["ca", "-batch", "-config", "ca.cnf", "-keyfile", "ca.key", "-startdate", stamp(-CERTIFICATE_MARGIN_MS), "-enddate", stamp(CERTIFICATE_MARGIN_MS)];
  writeFileSync(join(dir, "ca.cnf"), "[ca]\ndefault_ca=test\n[test]\nnew_certs_dir=.\ndatabase=index.txt\nrand_serial=yes\ndefault_md=sha256\npolicy=any\n[any]\ncommonName=supplied\n");
  writeFileSync(join(dir, "index.txt"), "");
  writeFileSync(join(dir, "ca.ext"), "basicConstraints=critical,CA:TRUE\n");
  writeFileSync(join(dir, "server.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
  openssl(["req", ...ec, "-keyout", "ca.key", "-out", "ca.csr", "-subj", "/CN=ha-axi test CA"]);
  openssl([...sign, "-selfsign", "-in", "ca.csr", "-extfile", "ca.ext", "-out", "ca.pem"]);
  openssl(["req", ...ec, "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=127.0.0.1"]);
  openssl([...sign, "-cert", "ca.pem", "-in", "server.csr", "-extfile", "server.ext", "-out", "server.pem"]);
  return { key: readFileSync(join(dir, "server.key"), "utf8"), cert: readFileSync(join(dir, "server.pem"), "utf8"), caFile: join(dir, "ca.pem") };
}

function reply(response: ServerResponse, value: Reply): void {
  const body = value.body !== undefined ? value.body : value.json === undefined ? (value.text ?? "") : JSON.stringify(value.json);
  const contentType =
    value.contentType ??
    (value.body !== undefined ? "application/octet-stream" : value.json === undefined ? "text/plain; charset=utf-8" : "application/json");
  response.writeHead(value.status ?? 200, { "content-type": contentType, ...value.headers });
  response.end(body);
}

function lookup(routes: Readonly<Record<string, Reply>>, key: string): Reply | undefined {
  return routes[key] ?? Object.entries(routes).find(([pattern]) => pattern.endsWith("*") && key.startsWith(pattern.slice(0, -1)))?.[1];
}

function sequenced(route: Reply, served: WeakSet<Reply>): Reply {
  let current = route;
  while (current.next !== undefined && served.has(current)) current = current.next;
  served.add(current);
  return current;
}

function serveWebSocket(client: WebSocket, options: FakeHaOptions, messages: unknown[]): void {
  const send = (frame: unknown): void => {
    client.send(JSON.stringify(frame));
  };
  let authenticated = false;
  send({ type: "auth_required", ha_version: HA_VERSION });
  client.on("message", (data: Buffer) => {
    const message: unknown = JSON.parse(data.toString("utf8"));
    messages.push(message);
    const frame = clientFrame.parse(message);
    if (!authenticated) {
      authenticated = frame.type === "auth" && frame.access_token === options.token;
      if (authenticated) send({ type: "auth_ok", ha_version: HA_VERSION });
      else {
        send(authInvalid);
        client.close();
      }
      return;
    }
    const id = frame.id ?? 0;
    const reply = options.ws?.[frame.type] ?? DEFAULT_WS[frame.type] ?? { frames: () => [{ ...unknownCommand, id }] };
    if (reply.drop === true) {
      reply.frames?.(id, message);
      client.terminate();
    } else if (reply.raw !== undefined) client.send(reply.raw, { binary: reply.binary ?? false });
    else for (const item of reply.frames?.(id, message) ?? []) send(item);
  });
}

export async function startFakeHa(options: FakeHaOptions): Promise<FakeHa> {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-fake-"));
  const requests: Recorded[] = [];
  const messages: unknown[] = [];
  const served = new WeakSet<Reply>();
  type Waiter = { readonly match: (request: Recorded) => boolean; readonly resolve: (request: Recorded) => void };
  const waiters: Waiter[] = [];
  const record = (recorded: Recorded): void => {
    requests.push(recorded);
    for (const waiter of waiters.filter((candidate) => candidate.match(recorded))) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(recorded);
    }
  };
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const recorded = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks) };
      record(recorded);
      const agent = request.headers["user-agent"] ?? "";
      const pathname = new URL(recorded.url, "http://fake").pathname;
      const matched: Reply =
        options.cloudflareBlocksAll === true || !agent.startsWith("ha-axi/")
          ? { status: 403, json: cloudflare }
          : request.headers.authorization === `Bearer ${options.token}`
            ? sequenced(lookup(options.routes, `${recorded.method} ${pathname}`) ?? { status: 404, text: "404: Not Found" }, served)
            : { status: 401, text: unauthorized.body };
      const route: Reply = matched.handle === undefined ? matched : matched.handle(recorded);
      setTimeout(() => {
        void (route.until ?? Promise.resolve()).then(() => {
          if (route.reset === true) response.socket?.destroy();
          else reply(response, route);
        });
      }, route.delayMs ?? 0);
    });
  };
  const tls = options.tls ?? true;
  const { key, cert, caFile } = tls ? (options.certificates ?? testCertificates(dir)) : { key: "", cert: "", caFile: "" };
  const server: Server = tls ? createHttpsServer({ key, cert }, handle) : createHttpServer(handle);
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    record({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.alloc(0) });
    if (options.refuseWebSocketHandshake === "unauthorized") {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (options.refuseWebSocketHandshake === "stalled") {
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 1\r\n\r\n");
      return;
    }
    if (options.cloudflareBlocksAll === true || !(request.headers["user-agent"] ?? "").startsWith("ha-axi/")) {
      const body = JSON.stringify(cloudflare);
      const headers = `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${String(Buffer.byteLength(body))}\r\n\r\n`;
      socket.end(headers + body);
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      serveWebSocket(client, options, messages);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    origin: `${tls ? "https" : "http"}://127.0.0.1:${String(port)}`,
    caFile,
    requests,
    messages,
    requested: (match) => {
      const found = requests.find(match);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise<Recorded>((resolve) => {
        waiters.push({ match, resolve });
      });
    },
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
