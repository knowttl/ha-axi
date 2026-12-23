import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, resolveToken } from "../src/core/credentials/config.ts";
import { AxiError } from "../src/core/credentials/errors.ts";
import { configPath, writeLogPath } from "../src/core/credentials/paths.ts";
import { type Acl, PrivateFiles } from "../src/core/credentials/private-file.ts";
import { Redactor } from "../src/core/credentials/redact.ts";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ha-axi-sec-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function failure(action: () => unknown): AxiError {
  try {
    action();
  } catch (error) {
    if (error instanceof AxiError) return error;
    throw error;
  }
  throw new Error("expected an AxiError");
}

function recordingAcl(options: { failOnFile?: boolean; verified?: boolean; reparsePath?: string } = {}): Acl & { calls: [string, boolean][] } {
  const calls: [string, boolean][] = [];
  return {
    calls,
    checkPath(path) {
      if (path === options.reparsePath) throw new Error("reparse point");
    },
    restrict(path, directory) {
      calls.push([path, directory]);
      if (!directory) {
        expect(readFileSync(path, "utf8")).toBe("");
        if (options.failOnFile === true) throw new Error("simulated interruption");
      }
    },
    verify: () => options.verified ?? true,
  };
}

describe("CRED-007 core redaction", () => {
  it.each([
    ["backslashes in a session field", '{"session":"', "\\"],
    ["dotted names", "", "a."],
    ["dashed token starts", "", "eyJ-"],
    ["private key headers without an end", "", "-----BEGIN A-----"],
    ["escaped question marks", "", "\\\\u003f"],
    ["escaped ampersands", "", "\\\\u0026a"],
  ])("reads a long run of %s in linear time", (_, prefix, unit) => {
    const text = `${prefix}${unit.repeat(Math.ceil(400_000 / unit.length))}x"}`;
    const started = performance.now();
    expect(new Redactor().text(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("masks a private key block, a token after a dash and a URL password after masked text", () => {
    const redactor = new Redactor();
    expect(redactor.text("a-----BEGIN A----------BEGIN B-----k-----END B-----z-----BEGIN C-----")).toBe("a[REDACTED]z-----BEGIN C-----");
    expect(redactor.text("eyJa-eyJb eyJa.eyJb x-eyJa.b.c.d eyJa")).toBe("eyJa-eyJb eyJa.eyJb x-[REDACTED].d eyJa");
    expect(redactor.text("Bearer https://user:pw@host")).toBe("Bearer [REDACTED]://user:[REDACTED]@host");
    expect(redactor.text(String.raw`\\u0026#38;token=abc \\u003fa\u003ftoken=abc`)).toBe(String.raw`\\u0026#38;token=[REDACTED] \\u003fa\u003ftoken=[REDACTED]`);
  });

  it("removes registered tokens in raw, JSON-escaped and URL-encoded form and pattern secrets", () => {
    const redactor = new Redactor();
    const canary = 'canary"tok/en+7';
    redactor.register(canary);
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVAIBADANBgkqhkiG9w0BAQEFAASCAT4wggE6AgEAAkEA\n-----END PRIVATE KEY-----";
    const input = [
      `raw ${canary}`,
      `json ${JSON.stringify(canary)}`,
      `url ?t=${encodeURIComponent(canary)}`,
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoYS1heGkifQ.c2lnbmF0dXJlLXZhbHVl",
      `pem ${pem}`,
      "sas https://acct.blob.core.windows.net/c?sv=2022-11-02&sp=r&sig=AbC%2Fde%3D&se=2026",
      "conn DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=c2VjcmV0a2V5==;EndpointSuffix=core",
      'quoted AccountKey="c2VjcmV0"',
      'json ' + JSON.stringify('AccountKey="c2VjcmV0"'),
      "conn SharedAccessKey=other-contract",
      "header Authorization: Bearer opaque.bearer-value_1",
    ].join("\n");
    expect(redactor.text(input)).toBe(
      [
        "raw [REDACTED]",
        'json "[REDACTED]"',
        "url ?t=[REDACTED]",
        "jwt [REDACTED]",
        "pem [REDACTED]",
        "sas https://acct.blob.core.windows.net/c?sv=2022-11-02&sp=r&sig=[REDACTED]&se=2026",
        "conn DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=[REDACTED];EndpointSuffix=core",
        'quoted AccountKey="[REDACTED]"',
        'json ' + JSON.stringify('AccountKey="[REDACTED]"'),
        "conn SharedAccessKey=other-contract",
        "header Authorization: Bearer [REDACTED]",
      ].join("\n"),
    );
  });
});

describe("CRED-004 resolver", () => {
  it("strips a leading BOM and trailing CRLF from a file SecretRef and registers the token", () => {
    const file = join(dir, "token");
    writeFileSync(file, "\uFEFFcanary-file-token\r\n");
    chmodSync(file, 0o600);
    const redactor = new Redactor();
    const host = { platform: process.platform, env: {}, home: dir };
    expect(resolveToken({ file }, host, new PrivateFiles(), redactor)).toBe("canary-file-token");
    expect(redactor.text("sent canary-file-token")).toBe("sent [REDACTED]");
  });

  it("reads an env SecretRef from the named variable", () => {
    const host = { platform: process.platform, env: { MY_TOKEN: "canary-env-token" }, home: dir };
    expect(resolveToken({ env: "MY_TOKEN" }, host, new PrivateFiles(), new Redactor())).toBe("canary-env-token");
  });
});

describe("CRED-005 Windows branch with an injected DACL function", () => {
  it("applies the protected DACL to the directory and the temp file before content lands", () => {
    const acl = recordingAcl();
    const target = join(dir, "ha-axi", "config.json");
    new PrivateFiles("win32", acl).update(target, true, () => "{}\n");
    expect(readFileSync(target, "utf8")).toBe("{}\n");
    expect(acl.calls).toEqual([
      [join(dir, "ha-axi"), true],
      [join(dir, "ha-axi", ".config.json.tmp"), false],
    ]);
  });

  it("keeps the prior config.json and no temp file when a write is interrupted", () => {
    const target = join(dir, "config.json");
    writeFileSync(target, "prior\n");
    const error = failure(() => {
      new PrivateFiles("win32", recordingAcl({ failOnFile: true })).update(target, true, () => "next\n");
    });
    expect(error.code).toBe("CONFIG_INSECURE");
    expect(readFileSync(target, "utf8")).toBe("prior\n");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("refuses a regular-looking reparse file and ignores mode bits on ordinary files", () => {
    const file = join(dir, "token");
    writeFileSync(file, "canary");
    chmodSync(file, 0o644);
    expect(new PrivateFiles("win32", recordingAcl()).read(file, "secret")).toBe("canary");
    const files = new PrivateFiles("win32", recordingAcl({ reparsePath: file }));
    expect(failure(() => files.read(file, "secret")).code).toBe("CONFIG_INSECURE");
    expect(failure(() => files.read(file, "config")).code).toBe("CONFIG_INSECURE");
  });

  it("refuses to read a token with an unprotected DACL", () => {
    const file = join(dir, "token");
    writeFileSync(file, "canary");
    const files = new PrivateFiles("win32", recordingAcl({ verified: false }));
    expect(failure(() => files.read(file, "secret", true)).code).toBe("CONFIG_INSECURE");
  });

  it("holds exclusive access until the new credentials replace the prior file", () => {
    const target = join(dir, "config.json");
    writeFileSync(target, "prior");
    const files = new PrivateFiles("win32", recordingAcl());
    files.update(target, true, () => {
      const competing = failure(() => {
        files.update(target, true, () => "competing");
      });
      expect(competing.message).toContain("already exists");
      expect(readFileSync(target, "utf8")).toBe("prior");
      return "updated";
    });
    expect(readFileSync(target, "utf8")).toBe("updated");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it.each(["\\\\server\\share\\token", "\\\\?\\C:\\token", "token", "/abs/posix/token"])("refuses the file SecretRef %s", (file) => {
    const raw = JSON.stringify({ version: 1, profiles: { a: { origin: "https://a.example.test", token: { file } } } });
    const error = failure(() => parseConfig(raw, "config.json", "win32"));
    expect(error.code).toBe("CONFIG_INVALID");
    expect(error.message).toContain("profiles.a.token.file must be an absolute drive path");
  });

  it("uses APPDATA and LOCALAPPDATA and ignores XDG variables", () => {
    const host = {
      platform: "win32" as const,
      env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", XDG_CONFIG_HOME: "/xdg", XDG_STATE_HOME: "/xdg" },
      home: "C:\\Users\\u",
    };
    expect(configPath(host).path).toBe("C:\\Users\\u\\AppData\\Roaming\\ha-axi\\config.json");
    expect(writeLogPath(host)).toBe("C:\\Users\\u\\AppData\\Local\\ha-axi\\writes.log");
  });
});
