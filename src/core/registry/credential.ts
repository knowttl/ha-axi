import { z } from "zod";
import { grantIdSchema } from "./types.ts";

const secretRefSchema = z.union([
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  z.strictObject({ file: z.string().regex(/^(?:\/|[A-Za-z]:[\\/]).+/) }),
]);

export const hostedProfileSchema = z
  .strictObject({
    origin: z.string().regex(/^https:\/\/(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?$/),
    token: secretRefSchema.default({ env: "HA_AXI_TOKEN" }).meta({ "x-secret": true }),
    writes: z
      .strictObject({ allowWrites: z.boolean(), operations: z.array(grantIdSchema) })
      .default({ allowWrites: false, operations: [] }),
  })
  .meta({
    title: "Home Assistant credential profile",
    description: "AXI Credential Standard v2 hosted profile. Secret values must be references; hosted profiles are HTTPS-only and never carry allowInsecureHttp.",
  });

export const credentialSchemaJson = (): Record<string, unknown> => z.toJSONSchema(hostedProfileSchema, { target: "draft-7", io: "input" });
