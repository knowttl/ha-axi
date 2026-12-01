import { AxiError, errnoCode } from "../credentials/errors.ts";
import type { RestRequest, RestResponse, Session } from "./rest.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)/;

function transportError(error: unknown, origin: string): AxiError {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new AxiError("UPSTREAM_TIMEOUT", `${origin} did not respond in time`, ["Retry, or raise --timeout <ms> where the command accepts it"]);
  }
  const code = errnoCode(error instanceof Error ? error.cause : undefined) ?? "network error";
  return new AxiError("UPSTREAM_UNREACHABLE", `Cannot reach ${origin} (${code})`, [
    CERTIFICATE_ERROR.test(code)
      ? "Trust a private CA with NODE_EXTRA_CA_CERTS; certificate verification is never disabled"
      : "Check the profile origin and that Home Assistant is running",
  ]);
}

export async function mutateRest(session: Session, request: RestRequest): Promise<RestResponse> {
  const url = new URL(request.path, session.origin);
  for (const [key, value] of request.query ?? []) url.searchParams.append(key, value);
  const headers = new Headers(request.headers?.map(([key, value]): [string, string] => [key, value]));
  if (request.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  headers.set("authorization", `Bearer ${session.token}`);
  headers.set("user-agent", session.userAgent);
  const maxBytes = request.maxBytes ?? DEFAULT_MAX_BYTES;
  const label = `${request.method} ${request.path}`;
  try {
    const response = await fetch(url, {
      method: request.method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      ...(request.body === undefined ? {} : { body: request.body }),
    });
    if (response.status >= 300 && response.status <= 399) {
      await response.body?.cancel();
      throw new AxiError("UPSTREAM_ERROR", `${label} was redirected (HTTP ${String(response.status)}); redirects are never followed`, [
        "Set the profile origin to the address Home Assistant serves directly",
      ]);
    }
    if (response.status === 401) {
      await response.body?.cancel();
      throw new AxiError("AUTH_FAILED", `Home Assistant rejected the token for ${label} (HTTP 401)`, [
        "Create a new long-lived access token and point the profile's SecretRef at it",
      ]);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
    for (let chunk = await reader?.read(); chunk !== undefined && !chunk.done; chunk = await reader?.read()) {
      chunks.push(chunk.value);
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader?.cancel();
        break;
      }
    }
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      text: Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8"),
      truncated: size > maxBytes,
    };
  } catch (error) {
    if (error instanceof AxiError) throw error;
    throw transportError(error, session.origin);
  }
}
