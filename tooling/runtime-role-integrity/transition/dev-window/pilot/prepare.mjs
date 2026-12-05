import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import process from "node:process";

const [output, extra] = process.argv.slice(2);
const slug = "runtime-role-drain-pilot";
if (!output || extra) {
  throw new Error(
    "Usage: node prepare.mjs <ignored directory>/runtime-role-drain-pilot",
  );
}
const parent = realpathSync(dirname(resolve(output)));
const target = join(parent, basename(output));
if (
  basename(target) !== slug || !parent.split(sep).includes(".android-local")
) {
  throw new Error("Expected a new pilot directory under .android-local");
}

const handler = readFileSync(new URL("./handler.ts", import.meta.url));
const config = readFileSync(new URL("./supabase.toml", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const versions = {};
mkdirSync(target);
for (const version of ["v1", "v2"]) {
  const entry = readFileSync(new URL(`./${version}.ts`, import.meta.url));
  const workdir = join(target, version);
  const paths = {
    "supabase/config.toml": config,
    [`supabase/functions/${slug}/handler.ts`]: handler,
    [`supabase/functions/${slug}/index.ts`]: entry,
  };
  versions[version] = Object.fromEntries(
    Object.entries(paths).map(([name, contents]) => {
      const file = join(workdir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents, { flag: "wx" });
      return [name, digest(contents)];
    }),
  );
}
writeFileSync(
  join(target, "SHA256.json"),
  JSON.stringify({ slug, versions }, null, 2) + "\n",
  {
    flag: "wx",
  },
);
