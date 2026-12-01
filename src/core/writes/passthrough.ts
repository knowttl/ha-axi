import { AxiError } from "../credentials/errors.ts";
import { mutateRest } from "../transport/mutate.ts";
import { mutateWs } from "../transport/mutate-ws.ts";
import type { RestRequest, RestResponse, Session } from "../transport/rest.ts";
import type { WsRequest, WsResult } from "../transport/ws.ts";

function requireWriteEnabled(readOnly: boolean, label: string): void {
  if (readOnly) throw new AxiError("WRITE_DISABLED", `${label} is a raw write and HA_AXI_READ_ONLY is true; nothing was sent`, [
    "Raw reads on the read-safe allowlist still work while HA_AXI_READ_ONLY is true",
  ]);
}

export async function passthroughRest(session: Session, readOnly: boolean, request: RestRequest): Promise<RestResponse> {
  requireWriteEnabled(readOnly, `${request.method} ${request.path}`);
  return await mutateRest(session, request, "write");
}

export async function passthroughWs(session: Session, readOnly: boolean, request: WsRequest): Promise<WsResult> {
  requireWriteEnabled(readOnly, `WebSocket command ${request.type}`);
  return await mutateWs(session, request, "write");
}
