import { AxiError } from "../../core/credentials/errors.ts";
import { isReadPost, type ReadPost } from "../../core/transport/rest.ts";

export type RestTarget =
  | { readonly kind: "read-get"; readonly path: string }
  | { readonly kind: "read-post"; readonly path: ReadPost }
  | { readonly kind: "write"; readonly path: string };

const DEFERRED_PREFIXES = [
  "/api/hassio",
  "/api/backup",
  "/api/hacs",
  "/api/config/config_entries/flow",
  "/api/config/config_entries/options/flow",
  "/api/config/config_entries/subentries/flow",
];
const DEFERRED_SERVICES = /^\/api\/services\/hassio(?:\/|$)/;
const READ_GETS = /^\/api\/(?:|config|states(?:\/[^/]+)?|services|history\/period\/[^/]+|logbook\/[^/]+|calendars(?:\/[^/]+)?)$/;
const UNSAFE = /[?#\\\s]|\p{Cc}/u;

const invalid = (path: string, problem: string, help: readonly string[] = []): AxiError =>
  new AxiError("INVALID_ARGUMENT", `Path ${path} ${problem}`, help);

function decodeFully(path: string, raw: string): string {
  let decoded = path;
  for (let round = 0; round < 4; round++) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw invalid(raw, "has invalid percent-encoding");
    }
    if (next === decoded) return next.replace(/\/{2,}/g, "/");
    decoded = next;
  }
  throw invalid(raw, "is percent-encoded too many times");
}

export function classifyRest(method: string, raw: string): RestTarget {
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("://")) {
    throw invalid(raw, "is a full URL; pass a path under /api/ and keep the origin in the profile");
  }
  if (UNSAFE.test(raw)) {
    throw invalid(raw, "contains ?, #, a backslash, whitespace or a control character", ["Pass query parameters with --query <key>=<value>"]);
  }
  const collapsed = (raw.startsWith("/") ? raw : `/api/${raw}`).replace(/\/{2,}/g, "/");
  const path = collapsed === "/api" ? "/api/" : collapsed;
  const decoded = decodeFully(path, raw);
  if (UNSAFE.test(decoded) || decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    throw invalid(raw, "contains a dot segment or an encoded unsafe character");
  }
  if (!path.startsWith("/api/") || !decoded.startsWith("/api/")) throw invalid(raw, "is not under /api/");
  const lower = decoded.toLowerCase();
  if (DEFERRED_PREFIXES.some((prefix) => lower.startsWith(prefix)) || DEFERRED_SERVICES.test(lower)) {
    throw invalid(raw, "is in a family deferred to v2 (Supervisor, backups, HACS or integration config flows) and is refused for every method");
  }
  if (method === "GET" && READ_GETS.test(decoded)) return { kind: "read-get", path };
  if (method === "POST" && isReadPost(decoded)) return { kind: "read-post", path: decoded };
  return { kind: "write", path };
}
