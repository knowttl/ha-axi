import { unescape as decodePercentEscapes } from "node:querystring";
import { AxiError } from "../../core/credentials/errors.ts";
import { SECRETS_HINT } from "../../core/credentials/redact.ts";
import { isReadPost, type ReadPost } from "../../core/transport/rest.ts";
import { isWsRead, type WsPayload, type WsRead } from "../../core/transport/ws.ts";

export type RestTarget =
  | { readonly kind: "read-get"; readonly path: string }
  | { readonly kind: "read-post"; readonly path: ReadPost }
  | { readonly kind: "write"; readonly path: string };

export type WsTarget = { readonly kind: "read"; readonly type: WsRead } | { readonly kind: "write" };
export type WsAccess = { readonly hosted: boolean; readonly showSecrets: boolean | undefined };

const WS_CREDENTIAL_PREFIXES = ["auth/", "config/auth/", "config/auth_provider/", "backup/config/", "supervisor/api/"];
const WS_CHECKED_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  "supervisor/": ["supervisor/subscribe", "supervisor/event"],
  "hassio/": ["hassio/update/addon", "hassio/update/core", "hassio/update/config/info", "hassio/update/config/update"],
  "backup/": [
    "backup/info", "backup/details", "backup/delete", "backup/restore", "backup/can_decrypt_on_download", "backup/generate",
    "backup/generate_with_automatic_settings", "backup/start", "backup/end", "backup/agents/info", "backup/subscribe_events",
  ],
  "hacs/": [
    "hacs/info", "hacs/critical/list", "hacs/critical/acknowledge", "hacs/repositories/list", "hacs/repositories/clear_new",
    "hacs/repositories/removed", "hacs/repositories/add", "hacs/repositories/remove", "hacs/repository/info", "hacs/repository/ignore",
    "hacs/repository/state", "hacs/repository/version", "hacs/repository/beta", "hacs/repository/download", "hacs/repository/remove",
    "hacs/repository/refresh", "hacs/repository/release_notes", "hacs/repository/releases",
  ],
};
const ACCOUNT_WRITES = [
  "config/auth/create", "config/auth/update", "config/auth/delete", "config/auth_provider/homeassistant/create",
  "config/auth_provider/homeassistant/delete", "config/auth_provider/homeassistant/change_password",
  "config/auth_provider/homeassistant/admin_change_password", "config/auth_provider/homeassistant/admin_change_username",
  "backup/config/update",
];
const SUPERVISOR_SESSIONS = /^\/(?:ingress(?:\/|$)|auth$|backups\/[^/]+\/download$|(?:core|homeassistant)\/(?:api(?:\/|$)|websocket$))/;
const HOSTED_WS_FAMILIES = ["hassio/", "supervisor/", "auth/", "config/auth/", "config/auth_provider/", "backup/", "hacs/", "config_entries/flow/"];
const HOSTED_REST_FAMILIES = [
  "/api/hassio",
  "/api/backup",
  "/api/hacs",
  "/api/config/config_entries/flow",
  "/api/config/config_entries/options/flow",
  "/api/config/config_entries/subentries/flow",
  "/api/services/hassio/",
];
const RESERVED_FIELDS = ["id", "type"];
const CREDENTIAL_PATHS = /^\/api\/(?:hassio\/backups\/[^/]+\/download|backup\/download)(?:\/|$)/;
const CHECKED_FAMILY = /^\/api\/(?:hassio|hassio_ingress|backup|hacs)(?:\/|$)/;
const LOGS = "logs(?:/follow|/boots/-?\\d+(?:/follow)?)?";
const CHECKED_ROUTES: Readonly<Record<string, RegExp>> = {
  GET: new RegExp(`^/api/hassio/(?:backups/[a-f0-9]{8}(?:/info)?|(?:audio|cli|dns|multicast|observer|supervisor)/${LOGS}|core/(?:logs/latest|${LOGS})|host/logs(?:/follow|/boots(?:/-?\\d+(?:/follow)?)?)?|addons/[^/]+/(?:changelog|documentation|${LOGS})|(?:store/)?addons/[^/]+/(?:logo|icon))$`),
  POST: /^\/api\/(?:hassio\/backups\/(?:[a-f0-9]{8}\/restore\/(?:full|partial)|new\/upload)|backup\/upload)$/,
};
const PENDING = "may create or return a credential and is refused until a decision on credential routes";
const DIRECT_READ_GETS = /^\/api\/(?:|config|states(?:\/[^/]+)?|services|history\/period\/[^/]+|logbook\/[^/]+|calendars(?:\/[^/]+)?|config\/config_entries\/(?:entry|flow_handlers))$/;
export const READ_GETS = /^\/api\/(?:|config|states(?:\/[^/]+)?|services|history\/period\/[^/]+|logbook\/[^/]+|calendars(?:\/[^/]+)?)$/;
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

export function classifyRest(method: string, raw: string, hasBody: boolean, hosted = true): RestTarget {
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
  if (hosted && HOSTED_REST_FAMILIES.some((prefix) => lower.startsWith(prefix))) {
    throw invalid("is in a family deferred to v2 (Supervisor, backups, HACS or integration config flows) and is refused for every method");
  }
  if (CREDENTIAL_PATHS.test(lower)) {
    throw invalid("downloads a backup archive, which holds stored credentials, and is refused for every method");
  }
  if (CHECKED_FAMILY.test(lower) && path !== decoded) {
    throw invalid(`spells a Supervisor, ingress, backup or HACS route with percent-encoding, which is refused so that every check sees one form`);
  }
  if (CHECKED_FAMILY.test(lower) && !CHECKED_ROUTES[method]?.test(decoded)) {
    throw invalid(`is a Supervisor, ingress, backup or HACS route outside the checked list, ${PENDING}`);
  }
  if (method === "GET" && !hasBody && (hosted ? READ_GETS : DIRECT_READ_GETS).test(path)) return { kind: "read-get", path };
  if (method === "POST" && isReadPost(path)) return { kind: "read-post", path };
  return { kind: "write", path };
}

function supervisorEndpoint(payload: WsPayload): void {
  const endpoint = payload["endpoint"];
  if (typeof endpoint !== "string" || !/^\/[\w.~/-]*$/.test(endpoint)) {
    throw new AxiError("INVALID_ARGUMENT", "supervisor/api needs an endpoint path that starts with / and has no percent-encoding, query, whitespace or other special characters");
  }
  const normal = endpoint.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
  if (normal !== endpoint || endpoint.split("/").some((segment) => segment === "." || segment === "..")) {
    throw new AxiError("INVALID_ARGUMENT", `supervisor/api endpoint ${endpoint} must be spelled without repeated or trailing slashes and dot segments, so that every check sees one form`);
  }
  if (SUPERVISOR_SESSIONS.test(endpoint.toLowerCase())) {
    throw new AxiError("INVALID_ARGUMENT", `supervisor/api endpoint ${endpoint} creates or checks an ingress session, checks a login, downloads a backup archive or proxies Home Assistant with the Supervisor's own token, and is refused`);
  }
}

export const opensWithProfile = (type: string): boolean =>
  ["backup/config/info", "supervisor/api", "config/auth/list", ...ACCOUNT_WRITES].includes(type);

function opened(lower: string, payload: WsPayload, access: WsAccess): WsTarget | undefined {
  if (lower === "backup/config/info" && access.showSecrets === true) return { kind: "read", type: "backup/config/info" };
  if (lower === "backup/config/info" || (lower === "supervisor/api" && access.showSecrets !== true)) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${lower} can return secrets that Home Assistant stores and needs showSecrets`, [SECRETS_HINT]);
  }
  if (lower === "supervisor/api") {
    supervisorEndpoint(payload);
    return { kind: "write" };
  }
  if (lower === "config/auth/list") return { kind: "read", type: "config/auth/list" };
  return ACCOUNT_WRITES.includes(lower) ? { kind: "write" } : undefined;
}

function hostedFamily(type: string, payload: WsPayload): boolean {
  const family = `${type.toLowerCase()}/`;
  const domain = payload["domain"];
  return (family === "call_service/" && typeof domain === "string" && domain.toLowerCase() === "hassio")
    || HOSTED_WS_FAMILIES.some((prefix) => family.startsWith(prefix));
}

export function classifyWs(type: string, payload: WsPayload, access: WsAccess = { hosted: true, showSecrets: undefined }, profileRead = true): WsTarget {
  if (type === "") {
    throw new AxiError("INVALID_ARGUMENT", "Command type must not be empty");
  }
  const reserved = RESERVED_FIELDS.filter((field) => Object.hasOwn(payload, field));
  if (reserved.length > 0) {
    throw new AxiError("INVALID_ARGUMENT", `Payload field ${reserved.join(" and ")} is reserved: ha-axi sets the WebSocket envelope id and type`, [
      "Pass the command type as the positional argument and leave id and type out of the payload",
    ]);
  }
  if (access.hosted && hostedFamily(type, payload) && !(profileRead && type === "backup/config/info" && access.showSecrets === true)) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${type} is in a family deferred to v2 (Supervisor, backups, HACS, integration config flows, or user and auth management) and is refused for reads and writes`);
  }
  const lower = type.toLowerCase().replace(/\\/g, "/").replace(/\s+/gu, "");
  if (WS_CREDENTIAL_PREFIXES.some((prefix) => `${lower}/`.startsWith(prefix))) {
    const target = profileRead && type === lower ? opened(lower, payload, access) : undefined;
    if (target !== undefined) return target;
    throw new AxiError("INVALID_ARGUMENT", `Command ${type} can create or return a credential (user and auth management, the backup encryption password, or any Supervisor endpoint) and is refused for reads and writes`);
  }
  const family = Object.keys(WS_CHECKED_FAMILIES).find((prefix) => `${lower}/`.startsWith(prefix));
  if (family !== undefined && type !== lower) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${JSON.stringify(type)} is in the checked ${family.slice(0, -1)} family but has capitals, whitespace or a backslash, so it is refused`);
  }
  if (family !== undefined && !WS_CHECKED_FAMILIES[family]?.includes(lower)) {
    throw new AxiError("INVALID_ARGUMENT", `Command ${type} is outside the checked ${family.slice(0, -1)} command list and ${PENDING}`);
  }
  return isWsRead(type, access.hosted) ? { kind: "read", type } : { kind: "write" };
}
