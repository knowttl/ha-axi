import { request as requestHttp, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { AxiError, errnoCode } from "../credentials/errors.ts";
import type { RestRequest, RestResponse, Session } from "./rest.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function transportError(error: unknown, origin: string, timedOut: boolean, effect: "read" | "write"): AxiError {
  if (timedOut) {
    return new AxiError("UPSTREAM_TIMEOUT", `${origin} did not respond in time`, effect === "write"
      ? ["The write outcome is unknown. Check Home Assistant state before sending it again."]
      : []);
  }
  const code = errnoCode(error) ?? "network error";
  return new AxiError("UPSTREAM_UNREACHABLE", `Cannot reach ${origin} (${code})`, [
    CERTIFICATE_ERROR.test(code)
      ? "Trust a private CA with NODE_EXTRA_CA_CERTS; certificate verification is never disabled"
      : "Check the profile origin and that Home Assistant is running",
  ]);
}

export async function mutateRest(session: Session, request: RestRequest, effect: "read" | "write"): Promise<RestResponse> {
  const url = new URL(request.path, session.origin);
  for (const [key, value] of request.query ?? []) url.searchParams.append(key, value);
  const headers = new Headers(request.headers?.map(([key, value]): [string, string] => [key, value]));
  if (request.body !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    if (!headers.has("content-length") && !headers.has("transfer-encoding")) headers.set("content-length", String(request.body.byteLength));
  }
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
  headers.set("authorization", `Bearer ${session.token}`);
  headers.set("user-agent", session.userAgent);
  const maxBytes = request.maxBytes ?? DEFAULT_MAX_BYTES;
  const label = `${request.method} ${request.path}`;
  const signal = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const send = url.protocol === "https:" ? requestHttps : requestHttp;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = send(url, { method: request.method, headers: Object.fromEntries(headers), signal, rejectUnauthorized: true }, resolve);
      outgoing.once("error", reject);
      outgoing.end(request.body);
    });
    const status = response.statusCode ?? 0;
    if (REDIRECT_STATUSES.has(status)) {
      response.destroy();
      throw new AxiError("UPSTREAM_ERROR", `${label} was redirected (HTTP ${String(status)}); redirects are never followed`, [
        "Set the profile origin to the address Home Assistant serves directly",
      ]);
    }
    if (status === 401) {
      response.destroy();
      throw new AxiError("AUTH_FAILED", `Home Assistant rejected the token for ${label} (HTTP 401)`, [
        "Create a new long-lived access token and point the profile's SecretRef at it",
      ]);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const body: AsyncIterable<Buffer> = response;
    for await (const chunk of body) {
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
    throw transportError(error, session.origin, signal.aborted, effect);
  }
}
