import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const evidence = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
if (args.length !== 1) {
  throw new Error("Uso: node restore-evidence.mjs --verify | <directorio-nuevo>");
}

const content = new Map();
const inventory = await readFile(join(evidence, "SHA256SUMS"), "utf8");
for (const line of inventory.trimEnd().split(/\r?\n/)) {
  const record = /^([0-9a-f]{64})  (files\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.txt)$/.exec(line);
  if (!record) throw new Error("Entrada SHA-256 inválida");
  const [, expected, stored] = record;
  if (stored.split("/").some((piece) => piece === "." || piece === "..")) {
    throw new Error("Ruta no admitida en el inventario");
  }
  const relative = stored.slice("files/".length, -".txt".length);
  if (content.has(relative)) throw new Error("Entrada duplicada: " + stored);
  const bytes = await readFile(join(evidence, stored));
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("Huella incorrecta: " + stored);
  }
  content.set(relative, bytes);
}

const listed = await readdir(join(evidence, "files"), { recursive: true, withFileTypes: true });
const actual = listed.filter((entry) => !entry.isDirectory());
if (!content.size || actual.length !== content.size || actual.some((entry) => !entry.isFile())) {
  throw new Error("El inventario y los archivos del respaldo difieren");
}

if (args[0] !== "--verify") {
  const output = resolve(args[0]);
  await mkdir(output);
  for (const [relative, bytes] of content) {
    const destination = join(output, relative);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes, { flag: "wx" });
  }
}
console.log(`Verificados ${content.size} archivos con SHA-256.`);
