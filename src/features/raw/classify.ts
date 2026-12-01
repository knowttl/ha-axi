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

const invalid = (problem: string, help: readonly string[] = []): AxiError =>
  new AxiError("INVALID_ARGUMENT", `Path ${problem}`, help);

function decodeFully(path: string): string {
  let decoded = path;
  for (let round = 0; round < 4; round++) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw invalid("has invalid percent-encoding");
    }
    if (next === decoded) return next.replace(/\/{2,}/g, "/");
    decoded = next;
  }
  throw invalid("is percent-encoded too many times");
}

export function classifyRest(method: string, raw: string): RestTarget {
  if (/^[a-z][a-z\d+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("://")) {
    throw invalid("is a full URL; pass a path under /api/ and keep the origin in the profile");
  }
  if (UNSAFE.test(raw)) {
    throw invalid("contains ?, #, a backslash, whitespace or a control character", ["Pass query parameters with --query <key>=<value>"]);
  }
  const collapsed = (raw.startsWith("/") ? raw : `/api/${raw}`).replace(/\/{2,}/g, "/");
  const path = collapsed === "/api" ? "/api/" : collapsed;
  const decoded = decodeFully(path);
  if (UNSAFE.test(decoded) || decoded.split("/").some((segment) => segment === "." || segment === "..")) {
    throw invalid("contains a dot segment or an encoded unsafe character");
  }
  if (!path.startsWith("/api/") || !decoded.startsWith("/api/")) throw invalid("is not under /api/");
  const lower = decoded.toLowerCase();
  if (DEFERRED_PREFIXES.some((prefix) => lower.startsWith(prefix)) || DEFERRED_SERVICES.test(lower)) {
    throw invalid("is in a family deferred to v2 (Supervisor, backups, HACS or integration config flows) and is refused for every method");
  }
  if (method === "GET" && READ_GETS.test(path)) return { kind: "read-get", path };
  if (method === "POST" && isReadPost(path)) return { kind: "read-post", path };
  return { kind: "write", path };
}
