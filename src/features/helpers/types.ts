import { z } from "zod";

export type Row = Readonly<Record<string, unknown>>;

export const HELPER_TYPES = ["input_boolean", "input_number", "input_text", "input_select", "input_datetime", "input_button", "counter", "timer", "schedule"] as const;
export type HelperType = (typeof HELPER_TYPES)[number];

export type Helper = {
  readonly type: HelperType;
  readonly listType: `${HelperType}/list`;
  readonly idKey: `${HelperType}_id`;
  readonly create: z.ZodType<Row>;
  readonly update: z.ZodType<Row>;
  readonly clearable: readonly string[];
  readonly fields: string;
};

const icon = z.string().optional();
const count = z.number().int();
const day = z.array(z.strictObject({ from: z.string(), to: z.string(), data: z.record(z.string(), z.unknown()).optional() })).optional();

function define(type: HelperType, required: z.ZodRawShape, optional: z.ZodRawShape, clearable: readonly string[]): Helper {
  const shape = { name: z.string().min(1), ...required, ...optional };
  return {
    type,
    listType: `${type}/list`,
    idKey: `${type}_id`,
    create: z.strictObject(shape),
    update: z.strictObject(shape).partial(),
    clearable,
    fields: Object.keys(shape).join(", "),
  };
}

export const HELPERS: readonly Helper[] = [
  define("input_boolean", {}, { icon, initial: z.boolean().optional() }, ["icon", "initial"]),
  define("input_number", { min: z.number(), max: z.number() }, {
    icon,
    initial: z.number().optional(),
    step: z.number().positive().optional(),
    mode: z.enum(["box", "slider"]).optional(),
    unit_of_measurement: z.string().optional(),
  }, ["icon", "initial", "unit_of_measurement"]),
  define("input_text", {}, {
    icon,
    initial: z.string().optional(),
    min: count.min(0).optional(),
    max: count.min(1).optional(),
    pattern: z.string().optional(),
    mode: z.enum(["text", "password"]).optional(),
  }, ["icon", "pattern"]),
  define("input_select", { options: z.array(z.string()).min(1) }, { icon, initial: z.string().optional() }, ["icon", "initial"]),
  define("input_datetime", {}, { icon, has_date: z.boolean().optional(), has_time: z.boolean().optional(), initial: z.string().optional() }, ["icon", "initial"]),
  define("input_button", {}, { icon }, ["icon"]),
  define("counter", {}, {
    icon,
    initial: count.optional(),
    step: count.min(1).optional(),
    minimum: count.optional(),
    maximum: count.optional(),
    restore: z.boolean().optional(),
  }, ["icon", "minimum", "maximum"]),
  define("timer", {}, { icon, duration: z.string().optional(), restore: z.boolean().optional() }, ["icon"]),
  define("schedule", {}, {
    icon,
    monday: day,
    tuesday: day,
    wednesday: day,
    thursday: day,
    friday: day,
    saturday: day,
    sunday: day,
  }, ["icon"]),
];
