import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Redactor, redactPayload, SECRETS_HINT } from "../src/core/credentials/redact.ts";
import { type FakeHa, startFakeHa, type WsReply } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog } from "./support/run.ts";

const CANARY = "credential-commands-token-5d1c";
const PASSWORD = "CALLER-PASS-7712";
const BACKUP_PASSWORD = "BACKUP-PASS-3390";
const MAIN_REFUSAL = "can create or return a credential (user and auth management, the backup encryption password, or any Supervisor endpoint) and is refused for reads and writes";
const output = z.record(z.string(), z.unknown());
const journal = (home: string): Record<string, unknown>[] =>
  existsSync(writeLog(home)) ? readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line !== "").map((line) => output.parse(JSON.parse(line))) : [];

let home: string;
let ha: FakeHa | undefined;

const result = (value: unknown): WsReply => ({ frames: (id) => [{ id, type: "result", success: true, result: value }] });
const unauthorized: WsReply = { frames: (id) => [{ id, type: "result", success: false, error: { code: "unauthorized", message: "Unauthorized" } }] };
const USER = { id: "u1", username: "new", name: "New", is_owner: false, is_active: true, system_generated: false, group_ids: [], credentials: [] };
const REPLIES: Record<string, WsReply> = {
  "config/auth/list": result([USER]),
  "config/auth/create": result({ user: USER }),
  "config/auth_provider/homeassistant/create": { frames: (id) => [{ id, type: "result", success: false, error: { code: "home_assistant_error", message: `rejected ${PASSWORD}` } }] },
  "config/auth_provider/homeassistant/admin_change_password": result(null),
  "backup/config/info": result({ config: { create_backup: { password: BACKUP_PASSWORD, include_database: true } } }),
  "backup/config/update": result(null),
  "supervisor/api": result({ name: "Mosquitto broker", options: { logins: [{ username: "mqtt", password: "ADDON-PASS-2201" }] } }),
};

async function serve(ws: Record<string, WsReply> = REPLIES): Promise<FakeHa> {
  ha = await startFakeHa({ token: CANARY, ws, routes: {} });
  return ha;
}

function profile(fields: Record<string, unknown> = {}): void {
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin: ha?.origin, ...fields } } }), { mode: 0o600 });
}

const env = (extra: Record<string, string> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha?.caFile ?? "", ...extra });
const sent = (): unknown[] => ha?.messages.filter((message) => output.parse(message)["type"] !== "auth") ?? [];
const ws = async (type: string, payload: unknown, extra: Record<string, string> = {}) => {
  const run = await runCli(["ws", type, "--stdin"], env(extra), JSON.stringify(payload));
  return { code: run.code, stdout: run.stdout, value: output.parse(decode(run.stdout)) };
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-credential-"));
});

afterEach(async () => {
  await ha?.close();
  ha = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("user management outside hosted runs", () => {
  it("lists users as a read, also in read-only mode", async () => {
    await serve();
    profile();
    const run = await ws("config/auth/list", {}, { HA_AXI_READ_ONLY: "true" });
    expect(run.value, "an empty secret field raises no notice").toEqual({ command: "config/auth/list", success: true, result: [{ ...USER, credentials: "[REDACTED]" }] });
  });

  it.each([
    ["config/auth/create", { name: "New", group_ids: ["system-users"] }],
    ["config/auth_provider/homeassistant/create", { user_id: "u1", username: "new", password: PASSWORD }],
    ["config/auth_provider/homeassistant/admin_change_password", { user_id: "u1", password: PASSWORD }],
  ])("sends %s as an ordinary write and keeps the caller's password hidden", async (type, payload) => {
    await serve();
    profile({ showSecrets: true });
    expect(output.parse(decode((await runCli(["ws", type, "--stdin"], env({ HA_AXI_READ_ONLY: "true" }), JSON.stringify(payload))).stdout))).toMatchObject({ error: { code: "WRITE_DISABLED" } });
    const run = await ws(type, payload);
    expect(sent()).toEqual([{ id: 1, type, ...payload }]);
    expect(run.stdout).not.toContain(PASSWORD);
    expect(run.value["secrets"]).toBeUndefined();
    expect(JSON.stringify(journal(home))).not.toContain(PASSWORD);
  });
});

describe("backup configuration", () => {
  it("needs showSecrets for the info that holds the backup password", async () => {
    await serve();
    profile();
    const refused = await ws("backup/config/info", {});
    expect(refused.value).toMatchObject({ error: { code: "INVALID_ARGUMENT" }, help: [SECRETS_HINT] });
    expect(sent()).toEqual([]);
    profile({ showSecrets: true });
    const shown = await ws("backup/config/info", {}, { HA_AXI_READ_ONLY: "true" });
    expect(shown.stdout).toContain(BACKUP_PASSWORD);
  });

  it("sends the update as an ordinary write and hides the password it sets", async () => {
    await serve();
    profile({ showSecrets: true });
    const run = await ws("backup/config/update", { create_backup: { password: PASSWORD } });
    expect(run.value).toMatchObject({ command: "backup/config/update", success: true });
    expect(sent()).toEqual([{ id: 1, type: "backup/config/update", create_backup: { password: PASSWORD } }]);
    expect(JSON.stringify(journal(home))).not.toContain(PASSWORD);
  });
});

describe("supervisor/api", () => {
  it("needs showSecrets and is always a write", async () => {
    await serve();
    profile();
    const payload = { endpoint: "/addons/core_mosquitto/info", method: "get" };
    expect((await ws("supervisor/api", payload)).value).toMatchObject({ error: { code: "INVALID_ARGUMENT" }, help: [SECRETS_HINT] });
    profile({ showSecrets: true });
    expect((await ws("supervisor/api", payload, { HA_AXI_READ_ONLY: "true" })).value).toMatchObject({ error: { code: "WRITE_DISABLED" } });
    expect(sent()).toEqual([]);
    const run = await ws("supervisor/api", payload);
    expect(run.stdout).toContain("ADDON-PASS-2201");
    expect(sent()).toEqual([{ id: 1, type: "supervisor/api", ...payload }]);
  });

  it.each([
    "/ingress/session", "/ingress/validate_session", "/Ingress/Session", "/ingress/abc/path", "/auth", "/AUTH", "/backups/0123abcd/download",
    "/core/api/states", "/core/api", "/core/websocket", "/homeassistant/api/config", "/homeassistant/websocket", "//ingress/session",
    "/ingress/session/", "/addons/../ingress/session", "/addons/./info", "/ingress%2fsession", "ingress/session", "/ingress/session?x=1", "/ingress session",
  ])("refuses the own-session, proxy or archive endpoint %s with the switch on", async (endpoint) => {
    await serve();
    profile({ showSecrets: true });
    const run = await ws("supervisor/api", { endpoint, method: "post" });
    expect(run.code).toBe(2);
    expect(run.value).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    expect(sent()).toEqual([]);
  });
});

describe("always refused", () => {
  it.each(["auth/long_lived_access_token", "auth/sign_path", "auth/refresh_tokens", "auth/current_user"])("refuses %s with the switch on", async (type) => {
    await serve();
    profile({ showSecrets: true });
    const run = await ws(type, {});
    expect(run.value).toMatchObject({ error: { code: "INVALID_ARGUMENT", message: `Command ${type} ${MAIN_REFUSAL}` } });
    expect(sent()).toEqual([]);
  });
});

const HOSTED_REFUSAL = "is in a family deferred to v2 (Supervisor, backups, HACS, integration config flows, or user and auth management) and is refused for reads and writes";

describe("hosted runs keep the alpha.7 refusals", () => {
  const cases = [
    ["config/auth/list", {}], ["config/auth/create", { name: "New" }], ["config/auth_provider/homeassistant/admin_change_password", { user_id: "u1", password: PASSWORD }],
    ["backup/config/update", { create_backup: { password: PASSWORD } }], ["supervisor/api", { endpoint: "/addons/core_mosquitto/info", method: "get" }],
  ] as const;

  it.each([undefined, true])("refuses every opened command with the alpha.7 text when showSecrets is %s", async (shown) => {
    await serve();
    profile(shown === undefined ? {} : { showSecrets: shown });
    for (const [type, payload] of [...cases, ...(shown === undefined ? [["backup/config/info", {}] as const] : [])]) {
      const run = await ws(type, payload, { HA_AXI_HOSTED: "1" });
      expect(run.value, type).toEqual({ error: { code: "INVALID_ARGUMENT", message: `Command ${type} ${HOSTED_REFUSAL}` } });
    }
    expect(sent()).toEqual([]);
  });

  it("opens only the backup info, which is refused only for its vendor secret, with an explicit showSecrets: true", async () => {
    await serve();
    profile({ showSecrets: true });
    expect((await ws("backup/config/info", {}, { HA_AXI_HOSTED: "1" })).stdout).toContain(BACKUP_PASSWORD);
  });
});

describe("WebSocket unauthorized results", () => {
  it("reports a command checked before its handler as refused with nothing changed", async () => {
    await serve({ "config/auth/create": unauthorized });
    profile();
    const run = await ws("config/auth/create", { name: "New" });
    expect(run.value["help"]).toEqual(["Home Assistant refused WebSocket command config/auth/create (unauthorized), so nothing changed: Unauthorized"]);
    expect(journal(home).map((line) => line["outcome"]).filter(Boolean)).toEqual(["failed"]);
  });

  it.each(["call_service", "execute_script"])("keeps %s unknown because earlier steps may have run", async (type) => {
    await serve({ [type]: unauthorized });
    profile();
    const run = await ws(type, { domain: "script", service: "turn_on" });
    expect(String(run.value["help"])).toContain("after it may have run earlier steps");
    expect(journal(home).map((line) => line["outcome"]).filter(Boolean)).toEqual(["unknown_outcome"]);
  });
});

describe("redaction rules from review", () => {
  const own = 'own/"%-token-7f3a';
  const redactor = (hosted = false): Redactor => {
    const value = new Redactor();
    value.configure({ showSecrets: true, hosted });
    value.register(own);
    return value;
  };

  it("hides the credential percent-escaped with hex digits in any case, also right after a percent sign", () => {
    const escaped = encodeURIComponent(own);
    const forms = [escaped, escaped.replace(/%[\dA-F]{2}/g, (hex) => hex.toLowerCase()), escaped.replace("%2F", "%2f")];
    const text = redactor().text(["%", "%2", "%2f", "%%", "100%a", ""].flatMap((prefix) => forms.map((form) => prefix + form)).join(" "));
    for (const form of forms) expect(text).not.toContain(form);
    expect(text).not.toContain("token-7f3a");
  });

  it("leaves alone only a value that is exactly a placeholder", () => {
    const text = redactor().text("https://ha.example.test/x?token=***redacted***realsecret=&sig=[REDACTED]tail&api_key=%22[REDACTED]%22");
    expect(text).not.toContain("realsecret");
    expect(text).not.toContain("tail");
    const off = new Redactor();
    off.configure({ showSecrets: false, hosted: false });
    const shown = off.settle(z.record(z.string(), z.unknown()).parse(redactPayload({ password: "[SECRET hunter2]", api_key: "[SECRET default]" }, off))).value;
    expect(shown).toEqual({ password: "[REDACTED]", api_key: "[SECRET default]" });
  });

  it("keeps counts, limits and flags readable outside hosted runs, and hosted output as before", () => {
    const value = { token_count: 3, max_password_length: 64, has_password: true, password: 1234 };
    const standalone = new Redactor();
    standalone.configure({ showSecrets: false, hosted: false });
    expect(standalone.settle(z.record(z.string(), z.unknown()).parse(redactPayload(value, standalone))).value)
      .toEqual({ token_count: 3, max_password_length: 64, has_password: true, password: "[REDACTED]" });
    const hosted = new Redactor();
    hosted.configure({ showSecrets: undefined, hosted: true });
    expect(hosted.settle(z.record(z.string(), z.unknown()).parse(redactPayload(value, hosted))).value)
      .toEqual({ token_count: "[REDACTED]", max_password_length: "[REDACTED]", has_password: "[REDACTED]", password: "[REDACTED]" });
  });
});

describe("hosted and switch settings from review", () => {
  it("treats an empty HA_AXI_SHOW_SECRETS and HA_AXI_HOSTED as unset", async () => {
    await serve();
    const run = await runCli(["ws", "config/auth/list"], isolatedEnv(home, {
      HA_AXI_ORIGIN: ha?.origin ?? "", HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha?.caFile ?? "", HA_AXI_SHOW_SECRETS: "", HA_AXI_HOSTED: "",
    }));
    expect(output.parse(decode(run.stdout))).toMatchObject({ command: "config/auth/list", success: true });
  });

  it("shows profiles without a writes setting as read-only in a hosted run", async () => {
    await serve();
    profile();
    for (const [extra, allowed] of [[{}, true], [{ HA_AXI_HOSTED: "1" }, false]] as const) {
      const listed = z.object({ profiles: z.array(z.object({ allowWrites: z.boolean() })) }).parse(decode((await runCli(["profile", "list"], env(extra))).stdout));
      expect(listed.profiles.map((row) => row.allowWrites)).toEqual([allowed]);
    }
  });

  it("leaves out a 403 reason in a hosted run without the switch, which earlier releases never printed", async () => {
    ha = await startFakeHa({ token: CANARY, ws: {}, routes: { "POST /api/events/probe": { status: 403, text: "VENDOR-REASON-8121" } } });
    profile();
    const standalone = await runCli(["api", "POST", "/api/events/probe"], env());
    expect(JSON.stringify(journal(home))).toContain("VENDOR-REASON-8121");
    rmSync(writeLog(home), { force: true });
    const hosted = await runCli(["api", "POST", "/api/events/probe"], env({ HA_AXI_HOSTED: "1" }));
    expect(standalone.code).toBe(hosted.code);
    expect(JSON.stringify(journal(home))).not.toContain("VENDOR-REASON-8121");
  });

  it("hides a caller's secret that Home Assistant echoes, whatever the switch says", async () => {
    ha = await startFakeHa({ token: CANARY, ws: {}, routes: { "POST /api/events/probe": { json: { echoed: PASSWORD, message: `stored ${PASSWORD}` } } } });
    profile({ showSecrets: true });
    const body = join(home, "body.json");
    writeFileSync(body, JSON.stringify({ password: PASSWORD }), { mode: 0o600 });
    const run = await runCli(["api", "POST", "/api/events/probe", "--body-file", body], env());
    expect(run.stdout).not.toContain(PASSWORD);
    expect(output.parse(decode(run.stdout))["secrets"]).toBeUndefined();
  });
});
