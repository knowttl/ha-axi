import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

let cachedTestPython: string | undefined;

export function makeTestPythonWithPyYamlVersion(version: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ha-axi-pyyaml-test-"));
  writeFileSync(join(dir, "sitecustomize.py"), `import yaml\nyaml.__version__ = ${JSON.stringify(version)}\n`, "utf8");
  const wrapper = join(dir, `python3-pyyaml-${version}`);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexport PYTHONPATH="${dir}\${PYTHONPATH:+:$PYTHONPATH}"\nexec python3 "$@"\n`,
    "utf8",
  );
  chmodSync(wrapper, 0o755);
  process.once("exit", () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return wrapper;
}

export function getTestPyYaml603Python(): string {
  if (cachedTestPython !== undefined) return cachedTestPython;
  try {
    const version = execFileSync("python3", ["-c", "import yaml; print(getattr(yaml, '__version__', ''))"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (version === "6.0.3") {
      cachedTestPython = "python3";
      return cachedTestPython;
    }
  } catch {
    cachedTestPython = "python3";
    return cachedTestPython;
  }
  cachedTestPython = makeTestPythonWithPyYamlVersion("6.0.3");
  return cachedTestPython;
}

function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${content.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const remainder = content.byteLength % 512;
  const padding = remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder, 0);
  return Buffer.concat([header, content, padding]);
}

function buildTar(entries: Readonly<Record<string, Buffer>>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(entries)) {
    parts.push(tarEntry(name, content));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

export const TEST_RUN_STARTED_AT = "2026-12-02T00:50:00Z";
export const TEST_BACKUP_DATE = "2026-12-02T00:55:00Z";

export type BackupTarOptions = {
  readonly slug?: string;
  readonly date?: string;
  readonly protected?: boolean;
};

export function buildHaBackupTar(dataFiles: Readonly<Record<string, string>>, options: BackupTarOptions = {}): Buffer {
  const innerEntries: Record<string, Buffer> = {};
  for (const [name, text] of Object.entries(dataFiles)) {
    innerEntries[`data/${name}`] = Buffer.from(text, "utf8");
  }
  const innerTarGz = gzipSync(buildTar(innerEntries));
  return buildTar({
    "backup.json": Buffer.from(
      JSON.stringify({
        slug: options.slug ?? "test_backup",
        date: options.date ?? new Date().toISOString(),
        protected: options.protected ?? false,
      }),
      "utf8",
    ),
    "homeassistant.tar.gz": innerTarGz,
  });
}

export function buildEmptyValidBackupTar(slug = "test_backup", date?: string): Buffer {
  return buildHaBackupTar(
    {
      "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\nscript: !include scripts.yaml\n",
      "automations.yaml": "[]\n",
      "scenes.yaml": "[]\n",
      "scripts.yaml": "{}\n",
    },
    { slug, ...(date === undefined ? {} : { date }) },
  );
}
