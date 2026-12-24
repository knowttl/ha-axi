import type { z } from "zod";
import { resolveToken, type Selection } from "../credentials/config.ts";
import { AxiError } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import type { Redactor } from "../credentials/redact.ts";
import { CLOUDFLARE_HELP, mutateRest } from "./mutate.ts";

export { MAX_REST_RESPONSE_BYTES } from "./mutate.ts";

export const READ_POSTS = ["/api/config/core/check_config", "/api/template"] as const;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;

export type ReadPost = (typeof READ_POSTS)[number];
export type Session = { readonly origin: string; readonly token: string; readonly userAgent: string; readonly vendorText?: boolean };
export type Pairs = readonly (readonly [string, string])[];
type Base = {
  readonly path: string;
  readonly query?: Pairs;
  readonly headers?: Pairs;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
};
export type RestRequest = Base & { readonly method: string; readonly body?: Buffer };
export type ReadRequest = (Base & { readonly method: "GET" }) | (Base & { readonly method: "POST"; readonly path: ReadPost; readonly body?: Buffer });
export type RestResponse = { readonly status: number; readonly contentType: string; readonly text: string; readonly truncated: boolean };

export const isReadPost = (path: string): path is ReadPost => READ_POSTS.some((read) => read === path);

export function connect(selection: Selection, host: Host, files: PrivateFiles, redactor: Redactor, userAgent: string): Session {
  redactor.configure(selection);
  return {
    origin: selection.origin, token: resolveToken(selection.token, host, files, redactor, true), userAgent,
    vendorText: !selection.hosted || selection.showSecrets !== undefined,
  };
}

export const readRest = (session: Session, request: ReadRequest): Promise<RestResponse> => mutateRest(session, request, "read");

export function statusError(
  status: number,
  text: string,
  label: string,
  forbiddenHelp = "Use a token from a Home Assistant administrator account",
): AxiError {
  const message = `${label} returned HTTP ${String(status)}`;
  if (status === 403) {
    return new AxiError("FORBIDDEN", message, [
      /\b1010\b/.test(text)
        ? CLOUDFLARE_HELP
        : forbiddenHelp,
    ]);
  }
  return new AxiError(status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR", message);
}

export async function readJson<T>(session: Session, request: ReadRequest, schema: z.ZodType<T>): Promise<T> {
  const response = await readRest(session, { ...request, maxBytes: request.maxBytes ?? MAX_JSON_RESPONSE_BYTES });
  return parseJsonResponse(response, schema, `${request.method} ${request.path}`);
}

function isNotFoundMessage(response: RestResponse, notFound: string): boolean {
  if (response.truncated) return false;
  let body: unknown;
  try {
    body = JSON.parse(response.text);
  } catch {
    return false;
  }
  return typeof body === "object" && body !== null && "message" in body && body.message === notFound;
}

export async function readResource<T>(session: Session, path: string, notFound: string, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> {
  const response = await readRest(session, { method: "GET", path, maxBytes: MAX_JSON_RESPONSE_BYTES, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  const label = `GET ${path}`;
  if (response.status === 404 && !isNotFoundMessage(response, notFound)) throw new AxiError("UPSTREAM_ERROR", `${label} returned HTTP 404`);
  return parseJsonResponse(response, schema, label);
}

export const readEntityState = <T>(session: Session, entity: string, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> =>
  readResource(session, `/api/states/${entity}`, "Entity not found.", schema, timeoutMs);

function parseJsonResponse<T>(response: RestResponse, schema: z.ZodType<T>, label: string): T {
  if (response.status < 200 || response.status > 299) throw statusError(response.status, response.text, label);
  if (response.truncated) throw new AxiError("INVALID_RESPONSE", `${label} exceeded the response size bound`);
  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    throw new AxiError("INVALID_RESPONSE", `${label} did not return JSON`);
  }
  return validate(json, schema, label);
}

export function validate<T>(value: unknown, schema: z.ZodType<T>, label: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const field = issue?.path.map(String).join(".") ?? "";
  throw new AxiError("INVALID_RESPONSE", `${label} returned an unexpected shape at ${field === "" ? "(root)" : field}: ${issue?.message ?? "invalid"}`);
}
