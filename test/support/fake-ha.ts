import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export type Recorded = { readonly method: string; readonly url: string; readonly headers: IncomingHttpHeaders; readonly body: string };
export type Reply = {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly delayMs?: number;
};
export type FakeHa = { readonly origin: string; readonly caFile: string; readonly requests: Recorded[]; close(): Promise<void> };
type Options = { readonly token: string; readonly routes: Readonly<Record<string, Reply>>; readonly tls?: boolean; readonly cloudflareBlocksAll?: boolean };

const fixture = (name: string): unknown => z.unknown().parse(JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", name), "utf8")));
const unauthorized = z.object({ status: z.literal(401), body: z.string() }).parse(fixture("synthetic-rest-401.json"));
const cloudflare = fixture("synthetic-cloudflare-1010.json");

export const loadFixture = fixture;

function certificates(dir: string): { key: string; cert: string; caFile: string } {
  const openssl = (args: readonly string[]): void => {
    execFileSync("openssl", [...args], { cwd: dir, stdio: "ignore" });
  };
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl(["req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=ha-axi test CA"]);
  openssl(["req", ...ec, "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=127.0.0.1"]);
  writeFileSync(join(dir, "server.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost\n");
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "1", "-extfile", "server.ext"]);
  return { key: readFileSync(join(dir, "server.key"), "utf8"), cert: readFileSync(join(dir, "server.pem"), "utf8"), caFile: join(dir, "ca.pem") };
}

function reply(response: ServerResponse, value: Reply): void {
  const body = value.json === undefined ? (value.text ?? "") : JSON.stringify(value.json);
  const contentType = value.contentType ?? (value.json === undefined ? "text/plain; charset=utf-8" : "application/json");
  response.writeHead(value.status ?? 200, { "content-type": contentType, ...value.headers });
  response.end(body);
}

export async function startFakeHa(options: Options): Promise<FakeHa> {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-fake-"));
  const requests: Recorded[] = [];
  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const recorded = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
      requests.push(recorded);
      const agent = request.headers["user-agent"] ?? "";
      const pathname = new URL(recorded.url, "http://fake").pathname;
      const route: Reply =
        options.cloudflareBlocksAll === true || !agent.startsWith("ha-axi/")
          ? { status: 403, json: cloudflare }
          : request.headers.authorization === `Bearer ${options.token}`
            ? (options.routes[`${recorded.method} ${pathname}`] ?? { status: 404, text: "404: Not Found" })
            : { status: 401, text: unauthorized.body };
      setTimeout(() => {
        reply(response, route);
      }, route.delayMs ?? 0);
    });
  };
  const tls = options.tls ?? true;
  const { key, cert, caFile } = tls ? certificates(dir) : { key: "", cert: "", caFile: "" };
  const server: Server = tls ? createHttpsServer({ key, cert }, handle) : createHttpServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    origin: `${tls ? "https" : "http"}://127.0.0.1:${String(port)}`,
    caFile,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
