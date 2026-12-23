import { READ_POSTS } from "../../core/transport/rest.ts";
import { WS_READS } from "../../core/transport/ws.ts";
import type { FeatureDefinition } from "../../core/registry/types.ts";
import { READ_GETS } from "./classify.ts";

export const feature = {
  name: "raw",
  commands: [
    {
      name: "api",
      effect: "write",
      callEffects: {
        selector: "HTTP method, path and body",
        read: [{ method: "GET", pathPattern: READ_GETS.source, body: false }, { method: "POST", paths: [...READ_POSTS] }],
        otherwise: "write",
      },
      summary: "Send a REST request under /api/. Reads are the listed GET and POST routes. Every other call is a write that passes through unless HA_AXI_READ_ONLY=true. Supervisor routes outside a checked list, ingress and backup downloads are refused because they may return a credential",
    },
    {
      name: "ws",
      effect: "write",
      callEffects: { selector: "WebSocket command type", read: [{ types: [...WS_READS] }], otherwise: "write" },
      summary: "Send a WebSocket command. Reads are the listed command types. Every other command is a write that passes through unless HA_AXI_READ_ONLY=true. Commands that can return a credential are refused",
    },
  ],
} satisfies FeatureDefinition;
