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

const callRead = z.union([
  z.strictObject({ method: z.string().min(1), pathPattern: z.string().min(1), body: z.literal(false) }),
  z.strictObject({ method: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
  z.strictObject({ types: z.array(z.string().min(1)).min(1) }),
]);
const callEffects = z.strictObject({ selector: z.string().min(1), read: z.array(callRead).min(1), otherwise: z.literal("write") });

export const commandSchema = z.discriminatedUnion("effect", [
  z.strictObject({ name: commandName, effect: z.literal("read"), hosted, summary }),
  z.strictObject({ name: commandName, effect: z.literal("write"), grantId: grantIdSchema.optional(), callEffects: callEffects.optional(), hosted, summary })
    .refine((command) => (command.grantId === undefined) !== (command.callEffects === undefined), {
      path: ["grantId"],
      error: "A write declares a grantId, or callEffects when each call is labelled read or write",
    }),
  z.strictObject({ name: commandName, effect: z.literal("local-write"), hosted, summary }),
]);

export const featureSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  commands: z.array(commandSchema),
});

export type GrantId = z.infer<typeof grantIdSchema>;
type ParsedCommand = z.infer<typeof commandSchema>;
type ParsedWrite = Extract<ParsedCommand, { effect: "write" }>;
type Write = Omit<ParsedWrite, "grantId" | "callEffects"> &
  ({ grantId: GrantId; callEffects?: never } | { grantId?: never; callEffects: NonNullable<ParsedWrite["callEffects"]> });
export type Command = Exclude<ParsedCommand, { effect: "write" }> | Write;
export type Effect = Command["effect"];
export type FeatureDefinition = Omit<z.infer<typeof featureSchema>, "commands"> & { commands: Command[] };
export type Registry = { readonly features: readonly FeatureDefinition[] };
