import { z } from "zod";

export type Row = Readonly<Record<string, unknown>>;

const strategySchema = z.looseObject({ strategy: z.looseObject({ type: z.string() }), views: z.never().optional() });
const viewsSchema = z.looseObject({ views: z.array(z.unknown()), strategy: z.never().optional() });

export const configSchema = z.union([strategySchema, viewsSchema]);
export type Config = z.infer<typeof configSchema>;
type Strategy = z.infer<typeof strategySchema>;

export const isStrategy = (config: Config): config is Strategy => config.strategy !== undefined;

export const summary = (config: Config | null): Row | null => {
  if (config === null) return null;
  return isStrategy(config) ? { kind: "strategy", strategy: config.strategy.type } : { kind: "views", views: config.views.length };
};

export const dashboardRow = z.looseObject({
  id: z.string(),
  url_path: z.string(),
  title: z.string(),
  mode: z.string(),
  icon: z.string().nullish(),
  show_in_sidebar: z.boolean().optional(),
  require_admin: z.boolean().optional(),
});

export const resourceRow = z.looseObject({ id: z.string(), type: z.string(), url: z.string() });

const metadata = {
  title: z.string().min(1),
  icon: z.string(),
  show_in_sidebar: z.boolean(),
  require_admin: z.boolean(),
};

export const createSchema = z.strictObject({ url_path: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), ...metadata, icon: metadata.icon.optional(), show_in_sidebar: metadata.show_in_sidebar.optional(), require_admin: metadata.require_admin.optional() });
export const updateSchema = z.strictObject(metadata).partial();
