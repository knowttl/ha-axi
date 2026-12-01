import { readFileSync } from "node:fs";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError, errnoCode } from "../../core/credentials/errors.ts";
import { type Redactor, redactPayload } from "../../core/credentials/redact.ts";
import { type Handler, parse, secretName, selector } from "../../core/output/command.ts";
import { connect, type Pairs, readRest, type RestResponse } from "../../core/transport/rest.ts";
import { passthroughRest } from "../../core/writes/passthrough.ts";
import { classifyRest } from "./classify.ts";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "host"]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DEFAULT_MAX_BYTES = 512 * 1024;
const OPTIONS = {
  config: { type: "string" },
  profile: { type: "string" },
  query: { type: "string", multiple: true },
  header: { type: "string", multiple: true },
  "body-file": { type: "string" },
  stdin: { type: "boolean" },
  "max-bytes": { type: "string" },
  timeout: { type: "string" },
} as const;

function pairs(items: readonly string[] | undefined, separator: string, flag: string): Pairs {
  return (items ?? []).map((item) => {
    const index = item.indexOf(separator);
    const key = item.slice(0, index).trim();
    if (index < 1 || key === "") throw new AxiError("INVALID_ARGUMENT", `${flag} expects <name>${separator}<value>`);
    if (secretName(key) && flag === "--query") {
      throw new AxiError("INVALID_ARGUMENT", `--query ${key} is refused: credentials are never accepted in the query string`);
    }
    if (flag === "--header" && (!HEADER_NAME.test(key) || FORBIDDEN_HEADERS.has(key.toLowerCase()))) {
      throw new AxiError("INVALID_ARGUMENT", `--header ${key} is refused: ha-axi owns the Authorization, Proxy-Authorization, Cookie and Host headers`);
    }
    return [key, item.slice(index + 1).trim()];
  });
}

function integer(value: string | undefined, flag: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = /^\d+$/.test(value) ? Number(value) : 0;
  if (parsed < 1 || parsed > max) throw new AxiError("INVALID_ARGUMENT", `${flag} must be an integer from 1 to ${String(max)}`);
  return parsed;
}

function readBody(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new AxiError("INVALID_ARGUMENT", `--body-file ${path} cannot be read (${errnoCode(error) ?? "unknown error"})`);
  }
}

function vendorBody(response: RestResponse, redactor: Redactor): unknown {
  const text = redactor.text(response.text);
  if (response.truncated || !/json/i.test(response.contentType)) return text;
  try {
    const json: unknown = JSON.parse(text);
    return redactPayload(json);
  } catch {
    return text;
  }
}

const api: Handler = async (args, { host, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, OPTIONS, 2);
  const [verb = "", raw = ""] = positionals;
  const method = verb.toUpperCase();
  if (!METHODS.has(method)) throw new AxiError("INVALID_ARGUMENT", `Method ${verb} is not one of ${[...METHODS].join(", ")}`);
  const target = classifyRest(method, raw);
  const query = pairs(values.query, "=", "--query");
  const headers = pairs(values.header, ":", "--header");
  const file = values["body-file"];
  if (file !== undefined && values.stdin === true) throw new AxiError("INVALID_ARGUMENT", "Use at most one of --body-file and --stdin");
  const body = file !== undefined ? readBody(file) : values.stdin === true ? await stdin() : undefined;
  if (body !== undefined && method === "GET") throw new AxiError("INVALID_ARGUMENT", "GET requests take no body");
  const maxBytes = integer(values["max-bytes"], "--max-bytes", 64 * 1024 * 1024) ?? DEFAULT_MAX_BYTES;
  const timeoutMs = integer(values.timeout, "--timeout", 600_000);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  const base = { query, headers, maxBytes, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(body === undefined ? {} : { body }) };
  const response =
    target.kind === "read-get"
      ? await readRest(session, { ...base, method: "GET", path: target.path })
      : target.kind === "read-post"
        ? await readRest(session, { ...base, method: "POST", path: target.path })
        : await passthroughRest(session, selection.readOnly, { ...base, method, path: target.path });
  return {
    request: `${method} ${target.path}`,
    status: response.status,
    body: vendorBody(response, redactor),
    ...(response.truncated
      ? { truncated: true, help: [`The body was cut at ${String(maxBytes)} bytes; rerun with --max-bytes <n> to see more`] }
      : {}),
  };
};

export const handlers: Readonly<Record<string, Handler>> = { api };
