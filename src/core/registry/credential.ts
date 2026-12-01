import { z } from "zod";
import { grantIdSchema } from "./types.ts";

const secretRefSchema = z.union([
  z.strictObject({ env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  z.strictObject({ file: z.string().regex(/^(?:\/|[A-Za-z]:[\\/]).+/) }),
]);

const dnsLabel = "(?![xX][nN]--)[A-Za-z0-9-]+";
const dnsName = String.raw`(?:${dnsLabel}\.)*(?!(?:[0-9]+|0[xX][0-9A-Fa-f]*)\.?(?=:|$))${dnsLabel}\.?`;
const octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const ipv4 = String.raw`(?:${octet}\.){3}${octet}`;
const hextet = "[0-9A-Fa-f]{1,4}";
const compressedIpv6 = String.raw`(?=:*(?:${hextet}(?::+${hextet}){0,6})?:*\])(?:(?:${hextet}:)*${hextet})?::(?:${hextet}(?::${hextet})*)?`;
const ipv6 = String.raw`\[(?:(?:${hextet}:){7}${hextet}|${compressedIpv6})\]`;
const port = "(?=[0-9]{1,5}$)0*(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])";
const originPattern = new RegExp(String.raw`^https://(?:${dnsName}|${ipv4}|${ipv6})(?::${port})?$`);

export const hostedProfileSchema = z
  .strictObject({
    origin: z.string().regex(originPattern),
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
