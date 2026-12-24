import { z } from "zod";
import { grantIdSchema } from "./types.ts";

const secretRefSchema = z.union([
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  z.strictObject({ file: z.string().regex(/^(?:\/|[A-Za-z]:[\\/]).+/) }),
]);

const port = "(?=[0-9]{1,5}$)0*(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])";
const originPattern = new RegExp(String.raw`^https://(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+)(?::${port})?$`);

export const hostedProfileSchema = z
  .strictObject({
    origin: z.string().regex(originPattern),
    token: secretRefSchema.default({ env: "HA_AXI_TOKEN" }).meta({ "x-secret": true }),
    writes: z
      .strictObject({ allowWrites: z.boolean(), operations: z.array(grantIdSchema) })
      .default({ allowWrites: false, operations: [] }),
    showSecrets: z.boolean().optional().meta({ description: "Show secrets that Home Assistant returns, such as webhook IDs and integration passwords. Absent or false hides them. The tool's own token stays hidden." }),
  })
  .meta({
    title: "Home Assistant credential profile",
    description: "AXI Credential Standard v2 hosted profile. Secret values must be references; hosted profiles are HTTPS-only and never carry allowInsecureHttp.",
  });

export const credentialSchemaJson = (): Record<string, unknown> => z.toJSONSchema(hostedProfileSchema, { target: "draft-7", io: "input" });
