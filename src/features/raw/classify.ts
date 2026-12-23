import { unescape as decodePercentEscapes } from "node:querystring";
import { AxiError } from "../../core/credentials/errors.ts";
import { isReadPost, type ReadPost } from "../../core/transport/rest.ts";
import { isWsRead, type WsPayload, type WsRead } from "../../core/transport/ws.ts";

export type RestTarget =
  | { readonly kind: "read-get"; readonly path: string }
  | { readonly kind: "read-post"; readonly path: ReadPost }
  | { readonly kind: "write"; readonly path: string };

export type WsTarget = { readonly kind: "read"; readonly type: WsRead } | { readonly kind: "write" };

const WS_CREDENTIAL_PREFIXES = ["auth/", "config/auth/", "config/auth_provider/", "backup/config/"];
const WS_CREDENTIAL_TYPES = ["supervisor/api"];
const RESERVED_FIELDS = ["id", "type"];
const CREDENTIAL_PATHS = /^\/api\/(?:hassio\/backups\/[^/]+\/download|backup\/download)(?:\/|$)/;
export const READ_GETS = /^\/api\/(?:|config|states(?:\/[^/]+)?|services|history\/period\/[^/]+|logbook\/[^/]+|calendars(?:\/[^/]+)?|config\/config_entries\/(?:entry|flow_handlers))$/;
const UNSAFE = /[?#\\]|\p{Cc}/u;

const invalid = (problem: string, help: readonly string[] = []): AxiError =>
  new AxiError("INVALID_ARGUMENT", `Path ${problem}`, help);

function decodeFully(path: string): string {
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw invalid("has invalid percent-encoding");
  }
  for (let round = 1; round < 4; round++) {
    const next = decodePercentEscapes(decoded);
    if (next === decoded) return next.replace(/\/{2,}/g, "/");
    decoded = next;
  }
  throw invalid("is percent-encoded too many times");
}

export function classifyRest(method: string, raw: string, hasBody: boolean): RestTarget {
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("://")) {
    throw invalid("is a full URL; pass a path under /api/ and keep the origin in the profile");
  }
  if (UNSAFE.test(raw) || /\s/u.test(raw)) {
    throw invalid("contains ?, #, a backslash, whitespace or a control character", ["Pass query parameters with --query <key>=<value>"]);
  }
  const path = (raw.startsWith("/") ? raw : `/api/${raw}`).replace(/\/{2,}/g, "/");
  const decoded = decodeFully(path);
  if (UNSAFE.test(decoded) || decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    throw invalid("contains a dot segment or an encoded unsafe character");
  }
  if (!path.startsWith("/api/") || !decoded.startsWith("/api/")) throw invalid("is not under /api/");
  const lower = decoded.toLowerCase();
  if (CREDENTIAL_PATHS.test(lower)) {
    throw invalid("downloads a backup archive, which holds stored credentials, and is refused for every method");
  }
  if (method === "GET" && !hasBody && READ_GETS.test(path)) return { kind: "read-get", path };
  if (method === "POST" && isReadPost(path)) return { kind: "read-post", path };
  return { kind: "write", path };
}

export function classifyWs(type: string, payload: WsPayload): WsTarget {
  if (type === "") {
    throw new AxiError("INVALID_ARGUMENT", "Command type must not be empty");
  }
  const reserved = RESERVED_FIELDS.filter((field) => Object.hasOwn(payload, field));
  if (reserved.length > 0) {
    throw new AxiError("INVALID_ARGUMENT", `Payload field ${reserved.join(" and ")} is reserved: ha-axi sets the WebSocket envelope id and type`, [
      "Pass the command type as the positional argument and leave id and type out of the payload",
    ]);
  }
  const lower = type.toLowerCase();
  if (WS_CREDENTIAL_TYPES.includes(lower) || WS_CREDENTIAL_PREFIXES.some((prefix) => `${lower}/`.startsWith(prefix))) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${type} can create or return a credential (user and auth management, the backup encryption password, or any Supervisor endpoint) and is refused for reads and writes`);
  }
  return isWsRead(type) ? { kind: "read", type } : { kind: "write" };
}
