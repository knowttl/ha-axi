import { selectProfile } from "../../core/credentials/config.ts";
import { AxiError } from "../../core/credentials/errors.ts";
import { type Redactor, redactPayload } from "../../core/credentials/redact.ts";
import { type Handler, parse, PAYLOAD, payload as readPayload, readInput, registerInputSecrets, SELECT, secretName, selector } from "../../core/output/command.ts";
import { connect, MAX_REST_RESPONSE_BYTES, type Pairs, readRest, type RestResponse } from "../../core/transport/rest.ts";
import { readWs, type WsResult, wsRefusal } from "../../core/transport/ws.ts";
import { passthroughRest, passthroughWs } from "../../core/writes/passthrough.ts";
import { classifyRest, classifyWs, opensWithProfile, type WsTarget } from "./classify.ts";

const FORBIDDEN_HEADERS = new Set([
  "authorization", "proxy-authorization", "cookie", "host", "accept-encoding", "content-length", "transfer-encoding", "connection", "upgrade", "user-agent",
]);
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_TIMEOUT_MS = 600_000;
const WS_OPTIONS = { ...SELECT, ...PAYLOAD, timeout: { type: "string" }, "request-id": { type: "string" } } as const;
const OPTIONS = {
  ...SELECT,
  query: { type: "string", multiple: true },
  header: { type: "string", multiple: true },
  "body-file": { type: "string" },
  stdin: { type: "boolean" },
  "max-bytes": { type: "string" },
  timeout: { type: "string" },
  "request-id": { type: "string" },
} as const;

function pairs(items: readonly string[] | undefined, separator: string, flag: string): Pairs {
  return (items ?? []).map((item) => {
    const index = item.indexOf(separator);
    const key = item.slice(0, index).trim();
    if (index < 1 || key === "") throw new AxiError("INVALID_ARGUMENT", `${flag} expects <name>${separator}<value>`);
    const value = item.slice(index + 1);
    if (flag === "--query") {
      if (secretName(key) || /signature|^sig$/i.test(key)) {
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

function rejectReadRequestId(requestId: string | undefined): void {
  if (requestId !== undefined) throw new AxiError("INVALID_ARGUMENT", "--request-id applies to raw writes only; this request is a read", ["Remove --request-id"]);
}

const api: Handler = async (args, { host, hosted, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, OPTIONS, 2);
  const [verb = "", raw = ""] = positionals;
  if (!HTTP_TOKEN.test(verb)) throw new AxiError("INVALID_ARGUMENT", "Method must be a valid HTTP token");
  const method = verb.toUpperCase();
  if (method === "CONNECT") throw new AxiError("INVALID_ARGUMENT", "CONNECT is unavailable for raw REST requests");
  const file = values["body-file"];
  const target = classifyRest(method, raw, file !== undefined || values.stdin === true, hosted);
  if (target.kind !== "write") rejectReadRequestId(values["request-id"]);
  const query = pairs(values.query, "=", "--query");
  const headers = pairs(values.header, ":", "--header");
  if (file !== undefined && values.stdin === true) throw new AxiError("INVALID_ARGUMENT", "Use at most one of --body-file and --stdin");
  const body = file !== undefined ? readInput(file, "--body-file") : values.stdin === true ? await stdin() : undefined;
  registerBodySecrets(body, redactor);
  const maxBytes = integer(values["max-bytes"], "--max-bytes", MAX_REST_RESPONSE_BYTES) ?? DEFAULT_MAX_BYTES;
  const timeoutMs = integer(values.timeout, "--timeout", MAX_TIMEOUT_MS);
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, userAgent);
  const base = { query, headers, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(body === undefined ? {} : { body }) };
  const requestId = values["request-id"];
  let entryId: string | undefined;
  let response: RestResponse;
  if (target.kind === "write") {
    const sent = await passthroughRest({ host, files, redactor, session, readOnly: selection.readOnly, requestId }, { ...base, method, path: target.path });
    if ("replayed" in sent) return { request: `${method} ${target.path}`, ...sent.replayed };
    ({ result: response, entryId } = sent);
  } else {
    response = target.kind === "read-get"
      ? await readRest(session, { ...base, method: "GET", path: target.path })
      : await readRest(session, { ...base, method: "POST", path: target.path });
  }
  const { body: redactedBody, text } = vendorBody(response, redactor);
  const truncated = redactor.printedBytes(text) > maxBytes;
  return {
    request: `${method} ${target.path}`,
    status: response.status,
    ...(entryId === undefined ? {} : { entryId }),
    body: truncated ? redactor.cut(text, maxBytes) : redactedBody,
    ...(truncated
      ? { truncated: true, help: [`The body was cut at ${String(maxBytes)} bytes (set by --max-bytes)`] }
      : {}),
  };
};

function registerBodySecrets(body: Buffer | undefined, redactor: Redactor): void {
  if (body === undefined) return;
  try {
    registerInputSecrets(JSON.parse(body.toString("utf8")), redactor);
  } catch {
    return;
  }
}

const ws: Handler = async (args, { host, hosted, files, redactor, userAgent, stdin }) => {
  const { values, positionals } = parse(args, WS_OPTIONS, 1);
  const [type = ""] = positionals;
  const payload = (await readPayload(values, stdin, "raw", redactor)) ?? {};
  let early: WsTarget | undefined;
  let denied: unknown;
  try {
    early = classifyWs(type, payload, { hosted, showSecrets: undefined }, false);
  } catch (error) {
    if (!opensWithProfile(type)) throw error;
    denied = error;
  }
  let selection;
  try {
    selection = selectProfile(selector(values), host, files);
  } catch (error) {
    throw denied ?? error;
  }
  const target = early ?? classifyWs(type, payload, selection);
  if (target.kind === "read") rejectReadRequestId(values["request-id"]);
  const timeoutMs = integer(values.timeout, "--timeout", MAX_TIMEOUT_MS);
  const session = connect(selection, host, files, redactor, userAgent);
  const request = { type, payload, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  const requestId = values["request-id"];
  let entryId: string | undefined;
  let reply: WsResult;
  if (target.kind === "read") {
    reply = await readWs(session, { ...request, type: target.type });
  } else {
    const sent = await passthroughWs({ host, files, redactor, session, readOnly: selection.readOnly, requestId }, request);
    if ("replayed" in sent) return { command: type, ...sent.replayed };
    ({ result: reply, entryId } = sent);
  }
  const logged = entryId === undefined ? {} : { entryId };
  if (reply.success) return { command: type, success: true, ...logged, result: redactPayload(reply.result, redactor) };
  const refusal = target.kind === "write" ? wsRefusal(session, type, reply.error, redactor) : undefined;
  return {
    command: type,
    success: false,
    ...logged,
    error: redactPayload(reply.error, redactor),
    ...(reply.error.code === "unknown_command"
      ? { help: ["Home Assistant does not recognise this command type; check the spelling and that its integration is loaded"] }
      : refusal === undefined ? {} : { help: [refusal.message] }),
  };
};

export const handlers: Readonly<Record<string, Handler>> = { api, ws };
