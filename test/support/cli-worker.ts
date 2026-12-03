import { z } from "zod";
import { main } from "../../src/cli.ts";

const messageSchema = z.union([
  z.object({ close: z.literal(true) }),
  z.object({
    id: z.number(),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()).optional(),
    inputBase64: z.string().optional(),
  }),
]);

const baseEnv: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
);

function applyEnv(next: Readonly<Record<string, string>>): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in next)) Reflect.deleteProperty(process.env, key);
  }
  for (const [key, value] of Object.entries(next)) {
    process.env[key] = value;
  }
}

let queue: Promise<void> = Promise.resolve();

process.on("message", (raw: unknown) => {
  const message = messageSchema.parse(raw);
  if ("close" in message) {
    queue = queue.then(() => {
      process.exit(0);
    });
    return;
  }
  queue = queue.then(async () => {
    applyEnv(message.env ?? baseEnv);
    let stdout = "";
    let stderr = "";
    const input = message.inputBase64 === undefined ? Buffer.alloc(0) : Buffer.from(message.inputBase64, "base64");
    const code = await main(message.args, {
      stdin: () => Promise.resolve(input),
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
    });
    process.send?.({ id: message.id, code, stdout, stderr });
  });
});

process.on("disconnect", () => {
  process.exit(0);
});

process.send?.({ ready: true });
