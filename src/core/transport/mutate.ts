import { Agent as HttpAgent, request as requestHttp, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as requestHttps } from "node:https";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import type { RestRequest, RestResponse, Session } from "./rest.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_REST_RESPONSE_BYTES = 64 * 1024 * 1024;
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTTP_AGENT = new HttpAgent();
const HTTPS_AGENT = new HttpsAgent();

export const UNKNOWN_OUTCOME = "The write outcome is unknown. Check Home Assistant state before sending it again.";

export const outcomeUnknown = (error: AxiError): boolean => error.help.includes(UNKNOWN_OUTCOME);

export function rejectedStatus(response: IncomingMessage, label: string): AxiError | undefined {
  const status = response.statusCode ?? 0;
  if (REDIRECT_STATUSES.has(status) || (status === 300 && response.headers.location !== undefined)) {
    return new AxiError("UPSTREAM_ERROR", `${label} was redirected (HTTP ${String(status)}); redirects are never followed`, [
      "Set the profile origin to the address Home Assistant serves directly",
    ]);
  }
  return status === 401 ? authFailed(label, "HTTP 401") : undefined;
}

export const authFailed = (label: string, reason: string): AxiError =>
  new AxiError("AUTH_FAILED", `Home Assistant rejected the token for ${label} (${reason})`, [
    "Create a new long-lived access token and point the profile's SecretRef at it",
  ]);

export function transportError(error: unknown, origin: string, timedOut: boolean, dispatched: boolean, effect: "read" | "write"): AxiError {
  const unknownOutcome = dispatched && effect === "write";
  const connectionHelp = ["Check the profile origin and that Home Assistant is running"];
  if (timedOut) {
    const help = unknownOutcome ? [UNKNOWN_OUTCOME] : dispatched ? [] : connectionHelp;
    return new AxiError("UPSTREAM_TIMEOUT", `${origin} did not respond in time`, help);
  }
  const code = errnoCode(error) ?? "network error";
  if (unknownOutcome) return new AxiError("UPSTREAM_UNREACHABLE", `Lost the connection to ${origin} (${code})`, [UNKNOWN_OUTCOME]);
  return new AxiError("UPSTREAM_UNREACHABLE", `Cannot reach ${origin} (${code})`,
    CERTIFICATE_ERROR.test(code)
      ? ["Trust a private CA with NODE_EXTRA_CA_CERTS; certificate verification is never disabled"]
      : connectionHelp,
  );
}

export async function mutateRest(session: Session, request: RestRequest, effect: "read" | "write"): Promise<RestResponse> {
  const url = new URL(request.path, session.origin);
  for (const [key, value] of request.query ?? []) url.searchParams.append(key, value);
  const headers = new Headers(request.headers?.map(([key, value]): [string, string] => [key, value]));
  headers.delete("transfer-encoding");
  headers.delete("content-length");
  if (request.body !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    headers.set("content-length", String(request.body.byteLength));
  }
  headers.set("accept-encoding", "identity");
  headers.set("user-agent", session.userAgent);
  const maxBytes = request.maxBytes ?? MAX_REST_RESPONSE_BYTES;
  const label = `${request.method} ${request.path}`;
  const signal = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let dispatched = false;
  try {
    const https = url.protocol === "https:";
    const send = https ? requestHttps : requestHttp;
    const agent = https ? HTTPS_AGENT : HTTP_AGENT;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = send(url, { method: request.method, agent, signal, rejectUnauthorized: true }, resolve);
      outgoing.once("error", reject);
      outgoing.once("socket", (socket) => {
        if (outgoing.reusedSocket) dispatched = true;
        else socket.once(https ? "secureConnect" : "connect", () => {
          dispatched = true;
        });
      });
      outgoing.once("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new AxiError("UPSTREAM_ERROR", `${label} attempted to switch protocols (HTTP 101)`));
      });
      headers.forEach((value, name) => outgoing.setHeader(name, value));
      outgoing.setHeader("authorization", `Bearer ${session.token}`);
      outgoing.end(request.body);
    });
    const status = response.statusCode ?? 0;
    const rejected = rejectedStatus(response, label);
    if (rejected !== undefined) {
      response.destroy();
      throw rejected;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const body: AsyncIterable<Buffer> = response;
    for await (const chunk of body) {
      if (size + chunk.byteLength > MAX_REST_RESPONSE_BYTES) {
        throw new AxiError("UPSTREAM_ERROR", `${label} exceeded the ${String(MAX_REST_RESPONSE_BYTES)}-byte response limit`,
          effect === "write" ? [UNKNOWN_OUTCOME] : [],
        );
      }
      chunks.push(chunk.subarray(0, maxBytes - size));
      size += chunk.byteLength;
      if (size > maxBytes) break;
    }
    return {
      status,
      contentType: response.headers["content-type"] ?? "",
      text: Buffer.concat(chunks).toString("utf8"),
      truncated: size > maxBytes,
    };
  } catch (error) {
    if (error instanceof AxiError) throw error;
    throw transportError(error, session.origin, signal.aborted, dispatched, effect);
  }
}
