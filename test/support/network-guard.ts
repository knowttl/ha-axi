import net from "node:net";
import { pathToFileURL } from "node:url";

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3}|\[::1\])$/i;

function destination(args: unknown[]): string | undefined {
  const list: unknown[] = Array.isArray(args[0]) ? args[0] : args;
  const first = list[0];
  if (typeof first === "object" && first !== null) {
    if ("path" in first && typeof first.path === "string") return undefined;
    const host = "host" in first && typeof first.host === "string" ? first.host : "localhost";
    const port = "port" in first ? String(first.port) : "";
    return LOOPBACK.test(host) ? undefined : `${host}:${port}`;
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    const host = typeof list[1] === "string" ? list[1] : "localhost";
    return LOOPBACK.test(host) ? undefined : `${host}:${String(first)}`;
  }
  return undefined;
}

const original: unknown = Reflect.get(net.Socket.prototype, "connect");
if (typeof original !== "function") throw new Error("net.Socket.prototype.connect is not a function");
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
  const blocked = destination(args);
  if (blocked === undefined) {
    Reflect.apply(original, this, args);
    return this;
  }
  const message = `NETWORK_BLOCKED ${blocked} refused by the offline test guard; tests may only reach loopback`;
  process.stderr.write(`${message}\n`);
  const error = Object.assign(new Error(message), { code: "NETWORK_BLOCKED" });
  process.nextTick(() => this.destroy(error));
  return this;
};

const preload = `--import=${pathToFileURL(import.meta.filename).href}`;
const nodeOptions = process.env["NODE_OPTIONS"] ?? "";
if (!nodeOptions.includes(preload)) process.env["NODE_OPTIONS"] = `${nodeOptions} ${preload}`.trim();
