import { readFileSync } from "node:fs";
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runCli } from "./support/run.ts";

const commands = [
  ...["help", "auth status", "profile list", "profile set", "profile remove", "config path", "doctor", "status", "config check", "writes status", "writes pending",
    "logs list", "repairs list", "integrations list", "template render", "history get", "logbook list"].map((name) => ({
    name,
    effect: "read",
  })),
  { name: "api", effect: "passthrough" },
  { name: "ws", effect: "passthrough" },
];
const helpSchema = z.object({ commands: z.array(z.object({ name: z.string(), effect: z.string() })) });
const packageVersion = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;

describe("ha-axi help contract", () => {
  it("lists every registered command with its effect in --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(helpSchema.parse(decode(result.stdout)).commands).toEqual(commands);
  });

  it("prints the package version", async () => {
    const result = await runCli(["--version"]);
    expect(result.stdout).toBe(`ha-axi ${packageVersion}\n`);
  });

  it("fails loud on an unknown command with INVALID_ARGUMENT on stdout and exit 2", async () => {
    const result = await runCli(["frobnicate"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("code: INVALID_ARGUMENT");
  });
});
