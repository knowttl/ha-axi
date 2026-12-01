import { readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError, errnoCode } from "../../core/credentials/errors.ts";
import { type Redactor, redactPayload } from "../../core/credentials/redact.ts";
import { type Handler, parse, SELECT, secretName, selector } from "../../core/output/command.ts";
import { connect, MAX_REST_RESPONSE_BYTES, type Pairs, readRest, type RestResponse } from "../../core/transport/rest.ts";
import { passthroughRest } from "../../core/writes/passthrough.ts";
import { classifyRest } from "./classify.ts";

const FORBIDDEN_HEADERS = new Set([
  "authorization", "proxy-authorization", "cookie", "host", "accept-encoding", "content-length", "transfer-encoding", "connection", "upgrade",
]);
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DEFAULT_MAX_BYTES = 512 * 1024;
const OPTIONS = {
  ...SELECT,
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
    const value = item.slice(index + 1);
    if (flag === "--query") {
      if (secretName(key) || /^(?:sig|signature)$/i.test(key)) {
        throw new AxiError("INVALID_ARGUMENT", `--query ${key} is refused: credentials are never accepted in the query string`);
      }
      return [key, value];
    }
    if (!HTTP_TOKEN.test(key)) throw new AxiError("INVALID_ARGUMENT", "--header expects a valid HTTP field name");
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) {
      throw new AxiError("INVALID_ARGUMENT", `--header ${key} is refused: ha-axi controls this header`);
    }
    if (/[^\t -~]/.test(value)) {
      throw new AxiError("INVALID_ARGUMENT", "--header values may only contain printable ASCII and tabs");
    }
    return [key, value.trim()];
  });
}

function integer(value: string | undefined, flag: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = /^\d+$/.test(value) ? Number(value) : 0;
  if (parsed < 1 || parsed > max) throw new AxiError("INVALID_ARGUMENT", `${flag} must be an integer from 1 to ${String(max)}`);
  return parsed;
}

function readBody(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new AxiError("INVALID_ARGUMENT", `--body-file ${path} cannot be read (${errnoCode(error) ?? "unknown error"})`);
  }
}

function vendorBody(response: RestResponse, redactor: Redactor): { body: unknown; text: string } {
  const mediaType = response.contentType.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType === "application/json" || mediaType?.endsWith("+json")) {
    let json: unknown;
    try {
      json = JSON.parse(response.text);
    } catch {
      json = undefined;
    }
    if (json !== undefined) {
      const body = redactPayload(json, redactor);
      return { body, text: JSON.stringify(body) };
    }
  }
  const text = redactor.text(response.text);
  return { body: text, text };
}

const api: Handler = async (args, { host, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, OPTIONS, 2);
  const [verb = "", raw = ""] = positionals;
  if (!HTTP_TOKEN.test(verb)) throw new AxiError("INVALID_ARGUMENT", "Method must be a valid HTTP token");
  const method = verb.toUpperCase();
  if (method === "CONNECT") throw new AxiError("INVALID_ARGUMENT", "CONNECT is unavailable for raw REST requests");
  const target = classifyRest(method, raw);
  const query = pairs(values.query, "=", "--query");
  const headers = pairs(values.header, ":", "--header");
  const file = values["body-file"];
  if (file !== undefined && values.stdin === true) throw new AxiError("INVALID_ARGUMENT", "Use at most one of --body-file and --stdin");
  const body = file !== undefined ? readBody(file) : values.stdin === true ? await stdin() : undefined;
  if (body !== undefined && method === "GET") throw new AxiError("INVALID_ARGUMENT", "GET requests take no body");
  const maxBytes = integer(values["max-bytes"], "--max-bytes", MAX_REST_RESPONSE_BYTES) ?? DEFAULT_MAX_BYTES;
  const timeoutMs = integer(values.timeout, "--timeout", 600_000);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  const base = { query, headers, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(body === undefined ? {} : { body }) };
  const response =
    target.kind === "read-get"
      ? await readRest(session, { ...base, method: "GET", path: target.path })
      : target.kind === "read-post"
        ? await readRest(session, { ...base, method: "POST", path: target.path })
        : await passthroughRest(session, selection.readOnly, { ...base, method, path: target.path });
  const { body: redactedBody, text } = vendorBody(response, redactor);
  const truncated = Buffer.byteLength(text) > maxBytes;
  return {
    request: `${method} ${target.path}`,
    status: response.status,
    body: truncated ? new StringDecoder("utf8").write(Buffer.from(text).subarray(0, maxBytes)) : redactedBody,
    ...(truncated
      ? { truncated: true, help: [`The body was cut at ${String(maxBytes)} bytes (set by --max-bytes)`] }
      : {}),
  };
};

export const handlers: Readonly<Record<string, Handler>> = { api };
