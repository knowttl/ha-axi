import { z } from "zod";
import type { Redactor } from "../../core/credentials/redact.ts";
import { isEntityId, type Output } from "../../core/output/command.ts";
import type { WsRead } from "../../core/transport/ws.ts";

export type Row = Readonly<Record<string, unknown>>;
export type Filter = "domain" | "area" | "device" | "label" | "floor" | "manufacturer";
export type Flags = Readonly<Partial<Record<Filter, string>>>;

export type Kind = {
  readonly group: "entities" | "devices" | "areas" | "floors" | "labels";
  readonly noun: "entity" | "device" | "area" | "floor" | "label";
  readonly listType: WsRead;
  readonly writeType: string;
  readonly rowKey: string;
  readonly payloadKey: string;
  readonly isId: (value: string) => boolean;
  readonly idExample: string;
  readonly row: z.ZodType<Row>;
  readonly create?: z.ZodType<Row>;
  readonly update: z.ZodType<Row>;
  readonly deletable: boolean;
  readonly fields: string;
  readonly filters: Readonly<Partial<Record<Filter, (row: Row, value: string) => boolean>>>;
  readonly columns: (row: Row, redactor: Redactor) => Output;
  readonly warnings?: (before: Row, change: Row) => readonly string[];
};

const text = z.string().nullish();
const names = z.array(z.string()).nullish();
const nullableText = z.string().nullable();
const nameList = z.array(z.string());
const nonEmpty = (schema: z.ZodType<Row>): z.ZodType<Row> => schema.refine((value) => Object.keys(value).length > 0, "Pass at least one field to change");
const user = z.literal("user").nullable();

const labelFields = { name: z.string(), icon: nullableText, color: nullableText, description: nullableText };
const areaFields = {
  name: z.string(),
  aliases: nameList,
  floor_id: nullableText,
  icon: nullableText,
  labels: nameList,
  picture: nullableText,
  temperature_entity_id: nullableText,
  humidity_entity_id: nullableText,
};
const floorFields = { name: z.string(), level: z.number().int().nullable(), icon: nullableText, aliases: nameList };

const asText = (value: unknown, redactor: Redactor): string | null => (typeof value === "string" ? redactor.text(value) : null);
const asList = (value: unknown, redactor: Redactor): string | null =>
  Array.isArray(value) && value.length > 0 ? value.map((item) => redactor.text(typeof item === "string" ? item : "")).join(",") : null;
const slug = (value: string): boolean => /^[A-Za-z0-9_-]+$/.test(value);
const has = (value: unknown, wanted: string): boolean => Array.isArray(value) && value.includes(wanted);

export const KINDS: readonly Kind[] = [
  {
    group: "entities",
    noun: "entity",
    listType: "config/entity_registry/list",
    writeType: "config/entity_registry",
    rowKey: "entity_id",
    payloadKey: "entity_id",
    isId: isEntityId,
    idExample: "light.porch",
    row: z.looseObject({ entity_id: z.string(), name: text, original_name: text, area_id: text, device_id: text, disabled_by: text, hidden_by: text, labels: names }),
    update: nonEmpty(z.strictObject({
      area_id: nullableText,
      labels: nameList,
      name: nullableText,
      icon: nullableText,
      disabled_by: user,
      hidden_by: user,
      new_entity_id: z.string().refine(isEntityId, "Expected an entity ID such as light.porch"),
    }).partial()),
    deletable: false,
    fields: "area_id, labels, name, icon, disabled_by, hidden_by and new_entity_id",
    filters: {
      domain: (row, value) => typeof row["entity_id"] === "string" && row["entity_id"].startsWith(`${value}.`),
      area: (row, value) => row["area_id"] === value,
      device: (row, value) => row["device_id"] === value,
      label: (row, value) => has(row["labels"], value),
    },
    columns: (row, redactor) => ({
      entity_id: asText(row["entity_id"], redactor),
      name: asText(row["name"], redactor) ?? asText(row["original_name"], redactor),
      area_id: asText(row["area_id"], redactor),
      labels: asList(row["labels"], redactor),
      status: row["disabled_by"] != null ? "disabled" : row["hidden_by"] != null ? "hidden" : "enabled",
    }),
    warnings: (before, change) => [
      ...(change["disabled_by"] === "user" && before["disabled_by"] !== "user"
        ? ["Disabling removes the entity from the state machine, so automations, scripts and dashboards that use it stop working until it is enabled again"]
        : []),
      ...(typeof change["new_entity_id"] === "string" && change["new_entity_id"] !== before["entity_id"]
        ? ["Renaming does not update automations, scripts, scenes, dashboards or templates that use the old entity ID"]
        : []),
    ],
  },
  {
    group: "devices",
    noun: "device",
    listType: "config/device_registry/list",
    writeType: "config/device_registry",
    rowKey: "id",
    payloadKey: "device_id",
    isId: slug,
    idExample: "0123456789abcdef",
    row: z.looseObject({ id: z.string(), name: text, name_by_user: text, area_id: text, manufacturer: text, model: text, disabled_by: text, labels: names }),
    update: nonEmpty(z.strictObject({ area_id: nullableText, labels: nameList, name_by_user: nullableText, disabled_by: user }).partial()),
    deletable: false,
    fields: "area_id, labels, name_by_user and disabled_by",
    filters: {
      area: (row, value) => row["area_id"] === value,
      label: (row, value) => has(row["labels"], value),
      manufacturer: (row, value) => row["manufacturer"] === value,
    },
    columns: (row, redactor) => ({
      id: asText(row["id"], redactor),
      name: asText(row["name_by_user"], redactor) ?? asText(row["name"], redactor),
      area_id: asText(row["area_id"], redactor),
      manufacturer: asText(row["manufacturer"], redactor),
      model: asText(row["model"], redactor),
    }),
    warnings: (before, change) =>
      change["disabled_by"] === "user" && before["disabled_by"] !== "user"
        ? ["Disabling a device also disables its entities, so automations, scripts and dashboards that use them stop working until it is enabled again"]
        : [],
  },
  {
    group: "areas",
    noun: "area",
    listType: "config/area_registry/list",
    writeType: "config/area_registry",
    rowKey: "area_id",
    payloadKey: "area_id",
    isId: slug,
    idExample: "living_room",
    row: z.looseObject({ area_id: z.string(), name: z.string(), floor_id: text, labels: names }),
    create: z.strictObject(areaFields).partial({ aliases: true, floor_id: true, icon: true, labels: true, picture: true, temperature_entity_id: true, humidity_entity_id: true }),
    update: nonEmpty(z.strictObject(areaFields).partial()),
    deletable: true,
    fields: "name, aliases, floor_id, icon, labels, picture, temperature_entity_id and humidity_entity_id",
    filters: {
      floor: (row, value) => row["floor_id"] === value,
      label: (row, value) => has(row["labels"], value),
    },
    columns: (row, redactor) => ({
      area_id: asText(row["area_id"], redactor),
      name: asText(row["name"], redactor),
      floor_id: asText(row["floor_id"], redactor),
      labels: asList(row["labels"], redactor),
    }),
  },
  {
    group: "floors",
    noun: "floor",
    listType: "config/floor_registry/list",
    writeType: "config/floor_registry",
    rowKey: "floor_id",
    payloadKey: "floor_id",
    isId: slug,
    idExample: "ground_floor",
    row: z.looseObject({ floor_id: z.string(), name: z.string(), level: z.number().nullish() }),
    create: z.strictObject(floorFields).partial({ level: true, icon: true, aliases: true }),
    update: nonEmpty(z.strictObject(floorFields).partial()),
    deletable: true,
    fields: "name, level, icon and aliases",
    filters: {},
    columns: (row, redactor) => ({
      floor_id: asText(row["floor_id"], redactor),
      name: asText(row["name"], redactor),
      level: typeof row["level"] === "number" ? row["level"] : null,
    }),
  },
  {
    group: "labels",
    noun: "label",
    listType: "config/label_registry/list",
    writeType: "config/label_registry",
    rowKey: "label_id",
    payloadKey: "label_id",
    isId: slug,
    idExample: "holiday",
    row: z.looseObject({ label_id: z.string(), name: z.string(), color: text, description: text }),
    create: z.strictObject(labelFields).partial({ icon: true, color: true, description: true }),
    update: nonEmpty(z.strictObject(labelFields).partial()),
    deletable: true,
    fields: "name, icon, color and description",
    filters: {},
    columns: (row, redactor) => ({
      label_id: asText(row["label_id"], redactor),
      name: asText(row["name"], redactor),
      color: asText(row["color"], redactor),
      description: asText(row["description"], redactor),
    }),
  },
];
