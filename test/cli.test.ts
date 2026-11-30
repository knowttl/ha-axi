import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { registry } from "../src/generated/registry.ts";
import { runCli } from "./support/run.ts";

const commands = registry.features.flatMap((feature) => feature.commands);
const packageVersion = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;

describe("ha-axi help contract", () => {
  it("lists every registered command with its effect in --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`commands[${String(commands.length)}]{name,effect,summary}:`);
    for (const command of commands) expect(result.stdout).toContain(`  ${command.name},${command.effect},`);
  });

  it("documents every registered command in the packaged skill", () => {
    const skill = readFileSync("skills/ha-axi/SKILL.md", "utf8");
    for (const command of commands) expect(skill).toContain(`ha-axi ${command.name}`);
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
