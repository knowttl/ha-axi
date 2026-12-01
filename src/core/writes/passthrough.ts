import { AxiError } from "../credentials/errors.ts";
import { mutateRest } from "../transport/mutate.ts";
import type { RestRequest, RestResponse, Session } from "../transport/rest.ts";

export async function passthroughRest(session: Session, readOnly: boolean, request: RestRequest): Promise<RestResponse> {
  if (readOnly) {
    throw new AxiError("WRITE_DISABLED", `${request.method} ${request.path} is a raw write and HA_AXI_READ_ONLY is true; nothing was sent`, [
      "Raw reads on the read-safe allowlist still work while HA_AXI_READ_ONLY is true",
    ]);
  }
  return await mutateRest(session, request, "write");
}
