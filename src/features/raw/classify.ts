import { unescape as decodePercentEscapes } from "node:querystring";
import { AxiError } from "../../core/credentials/errors.ts";
import { isReadPost, type ReadPost } from "../../core/transport/rest.ts";
import { isWsRead, type WsPayload, type WsRead } from "../../core/transport/ws.ts";

export type RestTarget =
  | { readonly kind: "read-get"; readonly path: string }
  | { readonly kind: "read-post"; readonly path: ReadPost }
  | { readonly kind: "write"; readonly path: string };

export type WsTarget = { readonly kind: "read"; readonly type: WsRead } | { readonly kind: "write"; readonly type: string };

const WS_DEFERRED_PREFIXES = ["hassio/", "supervisor/", "auth/", "config/auth/", "config/auth_provider/", "backup/", "hacs/", "config_entries/flow/"];
const WS_TYPE = /^[\w./-]+$/;
const RESERVED_FIELDS = ["id", "type"];
const DEFERRED_PREFIXES = [
  "/api/hassio",
  "/api/backup",
  "/api/hacs",
  "/api/config/config_entries/flow",
  "/api/config/config_entries/options/flow",
  "/api/config/config_entries/subentries/flow",
  "/api/services/hassio/",
];
const READ_GETS = /^\/api\/(?:|config|states(?:\/[^/]+)?|services|history\/period\/[^/]+|logbook\/[^/]+|calendars(?:\/[^/]+)?)$/;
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
  if (DEFERRED_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    throw invalid("is in a family deferred to v2 (Supervisor, backups, HACS or integration config flows) and is refused for every method");
  }
  if (method === "GET" && !hasBody && READ_GETS.test(path)) return { kind: "read-get", path };
  if (method === "POST" && isReadPost(path)) return { kind: "read-post", path };
  return { kind: "write", path };
}

export function classifyWs(type: string, payload: WsPayload): WsTarget {
  if (!WS_TYPE.test(type)) {
    throw new AxiError("INVALID_ARGUMENT", "Command type may only contain letters, digits, underscores, dots, slashes and hyphens");
  }
  const reserved = RESERVED_FIELDS.filter((field) => Object.hasOwn(payload, field));
  if (reserved.length > 0) {
    throw new AxiError("INVALID_ARGUMENT", `Payload field ${reserved.join(" and ")} is reserved: ha-axi sets the WebSocket envelope id and type`, [
      "Pass the command type as the positional argument and leave id and type out of the payload",
    ]);
  }
  const family = `${type.toLowerCase()}/`;
  const domain = payload["domain"];
  const hassioService = family === "call_service/" && typeof domain === "string" && domain.trim().toLowerCase() === "hassio";
  if (hassioService || WS_DEFERRED_PREFIXES.some((prefix) => family.startsWith(prefix))) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${type} is in a family deferred to v2 (Supervisor, backups, HACS, integration config flows, or user and auth management) and is refused for reads and writes`);
  }
  return isWsRead(type) ? { kind: "read", type } : { kind: "write", type };
}
