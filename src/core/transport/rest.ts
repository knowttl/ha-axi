import type { z } from "zod";
import { resolveToken, type Selection } from "../credentials/config.ts";
import { AxiError } from "../credentials/errors.ts";
import type { Host } from "../credentials/paths.ts";
import type { PrivateFiles } from "../credentials/private-file.ts";
import type { Redactor } from "../credentials/redact.ts";
import { mutateRest } from "./mutate.ts";

export const READ_POSTS = ["/api/config/core/check_config", "/api/template"] as const;

export type ReadPost = (typeof READ_POSTS)[number];
export type Session = { readonly origin: string; readonly token: string; readonly userAgent: string };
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
  if (host.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" && new URL(selection.origin).protocol === "https:") {
    throw new AxiError("CONFIG_INSECURE", "HTTPS requires certificate verification", ["Unset NODE_TLS_REJECT_UNAUTHORIZED"]);
  }
  return { origin: selection.origin, token: resolveToken(selection.token, host, files, redactor, true), userAgent };
}

export const readRest = (session: Session, request: ReadRequest): Promise<RestResponse> => mutateRest(session, request, "read");

function statusError(response: RestResponse, label: string): AxiError {
  const status = `${label} returned HTTP ${String(response.status)}`;
  if (response.status === 403) {
    return new AxiError("FORBIDDEN", status, [
      /\b1010\b/.test(response.text)
        ? "Cloudflare refused the request signature (Error 1010); allow the ha-axi User-Agent in front of Home Assistant"
        : "Use a token from a Home Assistant administrator account",
    ]);
  }
  return new AxiError(response.status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR", status);
}

export async function readJson<T>(session: Session, request: ReadRequest, schema: z.ZodType<T>): Promise<T> {
  const response = await readRest(session, request);
  const label = `${request.method} ${request.path}`;
  if (response.status < 200 || response.status > 299) throw statusError(response, label);
  if (response.truncated) throw new AxiError("INVALID_RESPONSE", `${label} exceeded the response size bound`);
  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    throw new AxiError("INVALID_RESPONSE", `${label} did not return JSON`);
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const field = issue?.path.map(String).join(".") ?? "";
  throw new AxiError("INVALID_RESPONSE", `${label} returned an unexpected shape at ${field === "" ? "(root)" : field}: ${issue?.message ?? "invalid"}`);
}
