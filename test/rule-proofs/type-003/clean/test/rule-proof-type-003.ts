import { z } from "zod";

const stateSchema = z.object({ entity_id: z.string(), state: z.string() });

export function parseState(text: string): z.infer<typeof stateSchema> {
  const raw: unknown = JSON.parse(text);
  return stateSchema.parse(raw);
}
