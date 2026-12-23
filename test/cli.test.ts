import { readFileSync } from "node:fs";
import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runCli } from "./support/run.ts";

const commands = [
  { name: "actions list", effect: "read" },
  { name: "actions call", effect: "write" },
  { name: "events fire", effect: "write" },
  ...["automations list", "automations get", "automations traces", "automations trace-get"].map((name) => ({ name, effect: "read" })),
  ...["automations create", "automations update", "automations delete"].map((name) => ({ name, effect: "write" })),
  ...["help", "auth status", "profile list"].map((name) => ({ name, effect: "read" })),
  ...["profile set", "profile remove"].map((name) => ({ name, effect: "local-write" })),
  ...["config path", "doctor", "status", "config check", "writes status", "writes pending"].map((name) => ({ name, effect: "read" })),
  ...["dashboards list", "dashboards get", "dashboards resources"].map((name) => ({ name, effect: "read" })),
  ...["create", "update", "save", "delete"].map((name) => ({ name: `dashboards ${name}`, effect: "write" })),
  ...["logs list", "repairs list", "template render", "history get", "logbook list"].map((name) => ({ name, effect: "read" })),
  { name: "helpers list", effect: "read" },
  ...["create", "update", "delete"].map((name) => ({ name: `helpers ${name}`, effect: "write" })),
  ...["integrations list", "integrations get", "integrations handlers", "integrations flows list", "integrations subentries list"].map((name) => ({ name, effect: "read" })),
  ...["integrations reload", "integrations disable", "integrations enable", "integrations remove", "integrations subentries delete", "integrations flows start", "integrations options start", "integrations subentries start", "integrations flows resume", "integrations flows step", "integrations flows abort", "integrations flows ignore"].map((name) => ({ name, effect: "write" })),
  { name: "api", effect: "write" },
  { name: "ws", effect: "write" },
  ...["entities", "devices", "areas", "floors", "labels"].flatMap((group) => [
    { name: `registries ${group} list`, effect: "read" },
    ...(group === "entities" || group === "devices" ? [] : ["create"]).map((name) => ({ name: `registries ${group} ${name}`, effect: "write" })),
    { name: `registries ${group} update`, effect: "write" },
    ...(group === "entities" || group === "devices" ? [] : ["delete"]).map((name) => ({ name: `registries ${group} ${name}`, effect: "write" })),
  ]),
  { name: "states list", effect: "read" },
  { name: "states get", effect: "read" },
  { name: "states set", effect: "write" },
  ...["scripts", "scenes"].flatMap((group) => [
    ...["list", "get"].map((name) => ({ name: `${group} ${name}`, effect: "read" })),
    ...["create", "update", "delete"].map((name) => ({ name: `${group} ${name}`, effect: "write" })),
  ]),
];
const helpSchema = z.object({ commands: z.array(z.object({ name: z.string(), effect: z.string() })) });
const packageVersion = z.object({ version: z.string() }).parse(JSON.parse(readFileSync("package.json", "utf8"))).version;

describe("ha-axi help contract", () => {
  it("lists every registered command with its effect in --help", async () => {
    const result = await runCli(["--help"]);
    expect(result.code).toBe(0);
    expect(helpSchema.parse(decode(result.stdout)).commands).toEqual(commands);
  });

  it("documents every integration command in the packaged skill", async () => {
    const result = await runCli(["--help"]);
    const entries = helpSchema.parse(decode(result.stdout)).commands.filter((command) => command.name.startsWith("integrations "));
    const skill = readFileSync("skills/ha-axi/SKILL.md", "utf8");
    for (const entry of entries) expect(skill).toContain(`ha-axi ${entry.name}`);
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
