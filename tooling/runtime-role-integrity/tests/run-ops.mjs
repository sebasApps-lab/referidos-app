import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const testsDirectory = realpathSync(fileURLToPath(new URL(".", import.meta.url)));
const denoLauncher = process.env.RUNTIME_ROLE_DENO_LAUNCHER ?? fileURLToPath(
  new URL("../../../node_modules/deno/bin.cjs", import.meta.url),
);
const originalSuite = fileURLToPath(
  new URL(
    "./handler_test.ts",
    import.meta.url,
  ),
);
const roleSuite = fileURLToPath(
  new URL("../ops-proxy-role_test.ts", import.meta.url),
);
const cacheDirectory = mkdtempSync(join(testsDirectory, ".deno-cache-"));

try {
  const result = spawnSync(process.execPath, [
    denoLauncher,
    "test",
    "--no-config",
    "--no-lock",
    "--no-remote",
    "--no-npm",
    "--no-prompt",
    "--deny-net",
    "--deny-env",
    "--deny-read",
    "--deny-write",
    "--deny-run",
    "--deny-ffi",
    originalSuite,
    roleSuite,
    "set-password.test.ts",
  ], {
    cwd: testsDirectory,
    stdio: "inherit",
    env: {
      ...process.env,
      DENO_DIR: cacheDirectory,
      DENO_NO_UPDATE_CHECK: "1",
      DO_NOT_TRACK: "1",
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  const resolvedCache = realpathSync(cacheDirectory);
  const relativeCache = relative(testsDirectory, resolvedCache);
  if (isAbsolute(relativeCache) || !relativeCache.startsWith(".deno-cache-")) {
    throw new Error("El directorio temporal de Deno está fuera de la suite local.");
  }
  rmSync(resolvedCache, { recursive: true, force: true });
}
