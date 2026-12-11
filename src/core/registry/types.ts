import { z } from "zod";

export const grantIdSchema = z.enum([
  "actions.call",
  "states.set",
  "events.fire",
  "automations.write",
  "automations.delete",
  "scripts.write",
  "scripts.delete",
  "scenes.write",
  "scenes.delete",
  "registries.write",
  "registries.delete",
  "helpers.create",
  "helpers.update",
  "helpers.delete",
  "dashboards.write",
  "dashboards.delete",
  "integrations.flow",
  "integrations.manage",
  "integrations.delete",
]);

const commandName = z.string().regex(/^[a-z][a-z-]*( [a-z][a-z-]*)*$/);
const summary = z.string().min(1);
const hosted = z.literal("blocked").optional();

export const commandSchema = z.discriminatedUnion("effect", [
  z.strictObject({ name: commandName, effect: z.literal("read"), hosted, summary }),
  z.strictObject({ name: commandName, effect: z.literal("write"), grantId: grantIdSchema, hosted, summary }),
  z.strictObject({ name: commandName, effect: z.literal("passthrough"), hosted, summary }),
]);

export const featureSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  commands: z.array(commandSchema),
});

export type GrantId = z.infer<typeof grantIdSchema>;
export type Command = z.infer<typeof commandSchema>;
export type Effect = Command["effect"];
export type FeatureDefinition = z.infer<typeof featureSchema>;
export type Registry = { readonly features: readonly FeatureDefinition[] };
