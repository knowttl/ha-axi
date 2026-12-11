import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type Environment = Readonly<Record<string, string | undefined>>;
export type Host = { readonly platform: NodeJS.Platform; readonly env: Environment; readonly home: string };
export type ConfigSource = "flag" | "HA_AXI_CONFIG" | "default";
export type Located = { readonly path: string; readonly source: ConfigSource };

const TOOL = "ha-axi";

export const currentHost = (): Host => ({ platform: process.platform, env: process.env, home: homedir() });

export const pathApi = (platform: NodeJS.Platform): typeof posix => (platform === "win32" ? win32 : posix);

function setting(host: Host, name: string): string | undefined {
  const value = host.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function baseDir(host: Host, xdg: string, windows: string, windowsDefault: string, posixDefault: string): string {
  if (host.platform === "win32") return setting(host, windows) ?? win32.join(host.home, "AppData", windowsDefault);
  const value = setting(host, xdg);
  return value !== undefined && posix.isAbsolute(value) ? value : posix.join(host.home, ...posixDefault.split("/"));
}

export const configDir = (host: Host): string =>
  pathApi(host.platform).join(baseDir(host, "XDG_CONFIG_HOME", "APPDATA", "Roaming", ".config"), TOOL);

export const stateDir = (host: Host): string =>
  pathApi(host.platform).join(baseDir(host, "XDG_STATE_HOME", "LOCALAPPDATA", "Local", ".local/state"), TOOL);

export function configPath(host: Host, flag?: string): Located {
  const path = pathApi(host.platform);
  if (flag !== undefined) return { path: path.resolve(flag), source: "flag" };
  const env = setting(host, "HA_AXI_CONFIG");
  if (env !== undefined) return { path: path.resolve(env), source: "HA_AXI_CONFIG" };
  return { path: path.join(configDir(host), "config.json"), source: "default" };
}

export const defaultWriteLog = (host: Host): boolean => setting(host, "HA_AXI_WRITE_LOG") === undefined;

export function writeLogPath(host: Host): string {
  const path = pathApi(host.platform);
  const env = setting(host, "HA_AXI_WRITE_LOG");
  return env === undefined ? path.join(stateDir(host), "writes.log") : path.resolve(env);
}

export function handoffPath(host: Host, kind: string, flowId: string): string {
  const path = pathApi(host.platform);
  return path.join(stateDir(host), "flow-handoffs", `${kind}-${flowId}.url`);
}
