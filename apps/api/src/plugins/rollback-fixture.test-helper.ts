import { execFile } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const PLUGIN_ROLLBACK_SHA = "81c14b6ac8dbc537892f7b1f342ca8f718fdf0a6";
export const PLUGIN_ROLLBACK_MODULE_ENV = "VRATA_PLUGIN_ROLLBACK_STORAGE_MODULE";
const execute = promisify(execFile);

const readers = {
  v1: { sha: "e7a62d1f16c4045bc97ac1783e9e1fbf2aa3db48", env: "VRATA_ROOM_PAGES_ROLLBACK_API_ENTRY" },
  R: { sha: "c66bc01658411611c770557f404d2ad7e43d80b6", env: "VRATA_PLUGIN_READER_API_ENTRY" }
};

/** Build the historical workspace including its own SDK; linking W's dependencies masks format changes. */
export async function pluginReaderDist(t: TestContext, version: keyof typeof readers): Promise<string> {
  const { sha, env } = readers[version];
  const entry = process.env[env]?.trim();
  if (!entry && process.env.CI) throw new Error(`CI requires ${env} built from ${sha}`);
  const root = entry ? resolve(entry, "../../../..") : await realpath(await mkdtemp(join(tmpdir(), `vrata-reader-${version}-`)));
  const dist = join(root, "apps/api/dist");
  const git = async (...args: string[]) => (await execute("git", args, { cwd: root })).stdout.trim();
  if (entry) {
    if (await realpath(entry) !== join(dist, "index.js")) {
      throw new Error(`${env} must point to apps/api/dist/index.js built from ${sha}`);
    }
  } else {
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
    await git("clone", "--shared", "--no-checkout", workspace, ".");
    await git("checkout", "--detach", sha);
    await execute("pnpm", ["install", "--frozen-lockfile"], { cwd: root });
    // pnpm marks the workspace bin executable during installation.
    await chmod(join(root, "packages/asset-pipeline/bin/vrata.mjs"), 0o644);
    await execute("pnpm", ["--filter", "@vrata/api...", "build"], { cwd: root });
  }
  if (await git("rev-parse", "HEAD") !== sha) throw new Error(`${env} requires revision ${sha}`);
  if (await git("status", "--porcelain")) throw new Error(`Dirty plugin reader sources for ${sha}`);
  for (const name of ["index.js", "storage.js", "plugins/postgres.js", "plugins/http.js"]) {
    const path = join(dist, name);
    if (await realpath(path) !== path || !(await stat(path)).isFile()) throw new Error(`Invalid ${version} build: ${name}`);
  }
  return dist;
}

export function pluginRollbackModuleSetting(env: NodeJS.ProcessEnv): string | undefined {
  const path = env[PLUGIN_ROLLBACK_MODULE_ENV]?.trim();
  if (env.CI && !path) throw new Error(`CI requires ${PLUGIN_ROLLBACK_MODULE_ENV} from the independently checked out and built ${PLUGIN_ROLLBACK_SHA}`);
  return path || undefined;
}

export async function assertLocalPluginRollbackObject(workspace: string): Promise<void> {
  try { await execute("git", ["cat-file", "-e", `${PLUGIN_ROLLBACK_SHA}^{commit}`], { cwd: workspace }); }
  catch (cause) {
    throw new Error(`plugin_rollback_source_unavailable: prepare and build ${PLUGIN_ROLLBACK_SHA} and set ${PLUGIN_ROLLBACK_MODULE_ENV}`, { cause });
  }
}
