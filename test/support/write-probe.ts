import { readFileSync } from "node:fs";
import { z } from "zod";
import { selectProfile } from "../../src/core/credentials/config.ts";
import { AxiError } from "../../src/core/credentials/errors.ts";
import { currentHost } from "../../src/core/credentials/paths.ts";
import { PrivateFiles } from "../../src/core/credentials/private-file.ts";
import { Redactor } from "../../src/core/credentials/redact.ts";
import { errorOutput, parse, render, SELECT, selector } from "../../src/core/output/command.ts";
import { connect, readJson } from "../../src/core/transport/rest.ts";
import { type Readback, runWrite, WRITE_OPTIONS } from "../../src/core/writes/coordinator.ts";

const STATE = z.looseObject({ state: z.string() });
const version = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;
const host = currentHost();
const files = new PrivateFiles();
const redactor = new Redactor();

try {
  const { values, positionals } = parse(process.argv.slice(2), { ...SELECT, ...WRITE_OPTIONS, label: { type: "string" }, ws: { type: "boolean" } }, 1);
  const [entity = ""] = positionals;
  const selection = selectProfile(selector(values), host, files);
  const session = connect(selection, host, files, redactor, `ha-axi/${version}`);
  const path = `/api/states/${entity}`;
  const read = () => readJson(session, { method: "GET", path }, STATE);
  const verify = async (): Promise<Readback> => ({ outcome: (await read()).state === "on" ? "executed_verified" : "executed_mismatch" });
  const output = await runWrite(
    {
      grantId: "states.set",
      target: values.label ?? entity,
      ...(values.ws === true
        ? { ws: { type: "test/write_probe", payload: { entity_id: entity, state: "on" } } }
        : { rest: { method: "POST", path, body: Buffer.from(JSON.stringify({ state: "on" })) } }),
      before: read,
      verify,
    },
    values,
    { host, files, redactor, selection, session },
  );
  process.stdout.write(render(output, redactor));
} catch (error) {
  if (!(error instanceof AxiError)) throw error;
  process.stdout.write(render(errorOutput(error), redactor));
  process.exitCode = error.exitCode;
}
