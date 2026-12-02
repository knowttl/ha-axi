import { gzipSync } from "node:zlib";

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

export function buildHaBackupTar(dataFiles: Readonly<Record<string, string>>): Buffer {
  const innerEntries: Record<string, Buffer> = {};
  for (const [name, text] of Object.entries(dataFiles)) {
    innerEntries[`data/${name}`] = Buffer.from(text, "utf8");
  }
  const innerTarGz = gzipSync(buildTar(innerEntries));
  return buildTar({
    "backup.json": Buffer.from(JSON.stringify({ slug: "test_backup", protected: false }), "utf8"),
    "homeassistant.tar.gz": innerTarGz,
  });
}

export function buildEmptyValidBackupTar(): Buffer {
  return buildHaBackupTar({
    "configuration.yaml": "automation: !include automations.yaml\nscene: !include scenes.yaml\n",
    "automations.yaml": "[]\n",
    "scenes.yaml": "[]\n",
  });
}
