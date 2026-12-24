import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Redactor, redactPayload } from "../src/core/credentials/redact.ts";
import { type FakeHa, loadFixture, type Reply, startFakeHa } from "./support/fake-ha.ts";
import { isolatedEnv, runCli, writeLog } from "./support/run.ts";

const CANARY = "redaction-review-token-77a1";
const output = z.record(z.string(), z.unknown());
const cloudflare = loadFixture("synthetic-cloudflare-1010.json");
let home: string;
let ha: FakeHa | undefined;

async function serve(routes: Record<string, Reply>, fields: Record<string, unknown> = {}): Promise<FakeHa> {
  ha = await startFakeHa({ token: CANARY, routes });
  const dir = join(home, ".config", "ha-axi");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, defaultProfile: "home", profiles: { home: { origin: ha.origin, ...fields } } }), { mode: 0o600 });
  return ha;
}
const env = (extra: Record<string, string> = {}) => isolatedEnv(home, { HA_AXI_TOKEN: CANARY, NODE_EXTRA_CA_CERTS: ha?.caFile ?? "", ...extra });
const standalone = (): Redactor => {
  const redactor = new Redactor();
  redactor.configure({ showSecrets: undefined, hosted: false });
  return redactor;
};
const printed = (redactor: Redactor, value: Record<string, unknown>): Record<string, unknown> => redactor.settle(output.parse(redactPayload(value, redactor))).value;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ha-axi-redaction-review-"));
});

afterEach(async () => {
  await ha?.close();
  ha = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe("the own credential in more spellings", () => {
  it("is hidden with escaped slashes", () => {
    const redactor = standalone();
    redactor.register("own/token/value-1234");
    expect(redactor.text('{"note":"own\\/token\\/value-1234"}')).toBe('{"note":"[REDACTED]"}');
  });

  it.each(['pass/word"12345', "pass\\word/12345", 'a/b"c\\d/e-1234'])("is hidden when JSON escapes both a slash and another character in %s", (secret) => {
    const redactor = standalone();
    redactor.register(secret);
    expect(redactor.text(JSON.stringify({ note: secret }).replaceAll("/", "\\/"))).toBe('{"note":"[REDACTED]"}');
    expect(redactor.text(JSON.stringify({ note: secret }))).toBe('{"note":"[REDACTED]"}');
  });

  it("is hidden in RFC 3986 percent form with hex digits in either case", () => {
    const redactor = standalone();
    const secret = "tok'!(1)*end-1234";
    redactor.register(secret);
    const strict = encodeURIComponent(secret).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    for (const form of [strict, strict.toLowerCase()]) {
      expect(redactor.text(`https://ha.example.test/x?next=${form}#`), form).not.toContain("end-1234");
    }
  });
});

describe("secret names", () => {
  it("hides authSig in camera and media URLs and as an object key, also psk_key", () => {
    const redactor = standalone();
    expect(redactor.text("/api/camera_proxy_stream/camera.door?token=[REDACTED]&authSig=SIG-VALUE-4471")).not.toContain("SIG-VALUE-4471");
    const shown = JSON.stringify(printed(redactor, { authSig: "SIG-VALUE-4471", auth_sig: "SIG-VALUE-4471", psk_key: "PSK-VALUE-1182" }));
    expect(shown).not.toMatch(/SIG-VALUE|PSK-VALUE/);
  });

  it("keeps password expiry fields readable outside hosted runs and as on main in hosted runs", () => {
    const expiry = { password_expires_in: 3600, password_expiry: "2027-01-01" };
    expect(printed(standalone(), expiry)).toEqual(expiry);
    const hosted = new Redactor();
    hosted.configure({ showSecrets: undefined, hosted: true });
    expect(printed(hosted, expiry)).toEqual({ password_expires_in: "[REDACTED]", password_expiry: "[REDACTED]" });
  });

  it("treats only the exact mark as already hidden", () => {
    expect(standalone().text("/api/x?token=[REDACTED")).toBe("/api/x?token=[REDACTED]");
  });
});

describe("the work done for password fields", () => {
  it("runs one replacement pass for a text with many password fields and many known secrets", () => {
    for (const count of [1, 300]) {
      const redactor = standalone();
      for (let index = 0; index < count; index++) redactor.register(`registered-secret-value-${String(index)}`);
      const text = JSON.stringify(Array.from({ length: 2000 }, (_, index) => ({ password: `field-value-${String(index)}`, note: "x".repeat(400) })));
      const hidden = redactor.settleText(redactor.text(`${text}registered-secret-value-0`));
      expect(redactor.replacementPasses, `${String(count)} secrets`).toBe(1);
      expect(hidden).not.toMatch(/field-value|registered-secret-value-0/);
    }
  });

  it("still hides a password field that holds a known secret without a notice", () => {
    const redactor = standalone();
    redactor.register("registered-secret-value-9");
    expect(redactor.settle({ body: redactor.text('{"password":"registered-secret-value-9"}') })).toEqual({ value: { body: '{"password":"[REDACTED]"}' }, hidden: false });
  });
});

describe("--max-bytes counts what is printed", () => {
  it("counts the internal mark as the bytes of [REDACTED] and never splits it", () => {
    const redactor = standalone();
    const mark = redactor.hide("password", "x") ?? "";
    const text = `ab${mark}cd`;
    expect(redactor.printedBytes(text)).toBe(14);
    expect(redactor.settleText(redactor.cut(text, 11))).toBe("ab");
    expect(redactor.settleText(redactor.cut(text, 12))).toBe("ab[REDACTED]");
    expect(redactor.settleText(redactor.cut(text, 13))).toBe("ab[REDACTED]c");
  });

  it("returns the whole object in a hosted run as main does", async () => {
    await serve({ "GET /api/states/sensor.short": { json: { password: "ab", note: "123456" } } });
    const run = await runCli(["api", "GET", "/api/states/sensor.short", "--max-bytes", "45"], env({ HA_AXI_HOSTED: "1" }));
    expect(run.code).toBe(0);
    expect(output.parse(decode(run.stdout))).toEqual({ request: "GET /api/states/sensor.short", status: 200, body: { password: "[REDACTED]", note: "123456" } });
  });
});

describe("a Cloudflare 1010 block on a write", () => {
  it("keeps main's Cloudflare help on raw and dedicated writes", async () => {
    await serve({ "POST /api/states/sensor.cf": { status: 403, json: cloudflare }, "GET /api/states/sensor.cf": { json: { entity_id: "sensor.cf", state: "a", attributes: {}, last_changed: "2026-11-30T19:00:00+00:00" } } }, { writes: { allowWrites: true } });
    const raw = await runCli(["api", "POST", "/api/states/sensor.cf", "--stdin"], env(), JSON.stringify({ state: "b" }));
    expect(output.parse(decode(raw.stdout))).toMatchObject({ status: 403, body: { error_code: 1010 } });
    const outcome = readFileSync(writeLog(home), "utf8").split("\n").filter((line) => line.includes('"outcome"')).map((line) => output.parse(JSON.parse(line)));
    expect(outcome.at(-1)).toMatchObject({ outcome: "failed", code: "FORBIDDEN", message: "POST /api/states/sensor.cf returned HTTP 403" });
    const preview = output.parse(decode((await runCli(["states", "set", "sensor.cf", "b"], env({ HA_AXI_READ_ONLY: "true" }))).stdout));
    const dedicated = await runCli(["states", "set", "sensor.cf", "b", "--execute", "--confirm", String(preview["confirm"])], env());
    expect(dedicated.stdout).toContain("Cloudflare refused the request signature (Error 1010)");
    expect(dedicated.stdout).not.toContain("Home Assistant refused");
    expect(dedicated.stdout).toContain("code: FORBIDDEN");
  });
});
