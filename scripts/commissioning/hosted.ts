import { decode } from "@toon-format/toon";
import { z } from "zod";
import { isReadPost } from "../../src/core/transport/rest.ts";
import { isWsRead } from "../../src/core/transport/ws.ts";
import { classifyRest, classifyWs } from "../../src/features/raw/classify.ts";
import { CommissioningError, type AxiCliResult, type AxiCliRunner, type LiveRestRequest, type LiveRestResponse } from "./harness.ts";

export type HostedRoute = "direct" | "hosted";

const WS_WRITE = /\/(?:create|update|delete)$/;
const WS_READ = /\/(?:list|get)$/;

const errorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const wsOutputSchema = z.discriminatedUnion("success", [
  z.object({ success: z.literal(true), result: z.unknown() }),
  z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
const apiOutputSchema = z.object({ status: z.number().int(), body: z.unknown() });

export function routeHostedWs(type: string): HostedRoute {
  if (WS_WRITE.test(type)) return "hosted";
  if (isWsRead(type) || WS_READ.test(type)) return "direct";
  throw new CommissioningError(
    "INVALID_CONFIG",
    `Refused WebSocket ${type} in Artium mode: a case command must be a read sent directly to Home Assistant or a create, update or delete dispatched through Artium`,
  );
}

export function routeHostedRest(request: LiveRestRequest): HostedRoute {
  const method = request.method.toUpperCase();
  if (method === "GET" && request.body === undefined) return "direct";
  if (method === "POST" && isReadPost(request.path)) return "direct";
  return "hosted";
}

export function isHostedWrite(args: readonly string[]): boolean {
  if (args.includes("--execute")) return true;
  try {
    if (args[0] === "api") return classifyRest((args[1] ?? "").toUpperCase(), args[2] ?? "", args.includes("--stdin") || args.includes("--body-file")).kind === "write";
    if (args[0] === "ws") return classifyWs(args[1] ?? "", {}).kind === "write";
  } catch {
    return true;
  }
  return false;
}

function decodeOutput(result: AxiCliResult, label: string): unknown {
  let decoded: unknown;
  try {
    decoded = decode(result.stdout);
  } catch {
    throw new CommissioningError("UPSTREAM_ERROR", `${label} through Artium exited ${String(result.code)} with unreadable output`);
  }
  const failure = errorSchema.safeParse(decoded);
  if (result.code !== 0 || failure.success) {
    throw new CommissioningError(
      "UPSTREAM_ERROR",
      `${label} through Artium exited ${String(result.code)}: ${failure.success ? `${failure.data.error.code} ${failure.data.error.message}` : result.stdout.trim()}`,
      undefined,
      failure.success ? failure.data.error.code : undefined,
    );
  }
  return decoded;
}

export async function hostedWs(runAxi: AxiCliRunner, type: string, payload: Readonly<Record<string, unknown>>): Promise<unknown> {
  const label = `WebSocket command ${type}`;
  const output = wsOutputSchema.safeParse(decodeOutput(await runAxi(["ws", type, "--stdin"], { input: JSON.stringify(payload) }), label));
  if (!output.success) throw new CommissioningError("UPSTREAM_ERROR", `${label} through Artium returned an unexpected shape`);
  if (output.data.success) return output.data.result;
  throw new CommissioningError(
    "UPSTREAM_ERROR",
    `${label} failed (${output.data.error.code}): ${output.data.error.message}`,
    output.data.error.code,
  );
}

export async function hostedRest(runAxi: AxiCliRunner, request: LiveRestRequest): Promise<LiveRestResponse> {
  const method = request.method.toUpperCase();
  const label = `REST ${method} ${request.path}`;
  if (request.path.includes("?") || Object.keys(request.headers ?? {}).length > 0) {
    throw new CommissioningError("INVALID_CONFIG", `Refused ${label} in Artium mode: hosted writes take no query string or extra headers`);
  }
  const body = request.body === undefined ? undefined : Buffer.isBuffer(request.body) ? request.body.toString("utf8") : request.body;
  const args = ["api", method, request.path, ...(body === undefined ? [] : ["--stdin"])];
  const output = apiOutputSchema.safeParse(decodeOutput(await runAxi(args, body === undefined ? undefined : { input: body }), label));
  if (!output.success) throw new CommissioningError("UPSTREAM_ERROR", `${label} through Artium returned an unexpected shape`);
  const text = typeof output.data.body === "string" ? output.data.body : JSON.stringify(output.data.body);
  return {
    status: output.data.status,
    contentType: typeof output.data.body === "string" ? "text/plain" : "application/json",
    text,
    body: Buffer.from(text, "utf8"),
  };
}
