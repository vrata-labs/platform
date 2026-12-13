#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { shellQuote, stagingSshArgs } from "./staging-ssh.mjs";

const managedKeys = [
  "BASE_URL",
  "STAGING_ASSET_BASE_URL",
  "STAGING_ADMIN_TOKEN",
  "STAGING_SCENE_BUNDLE_VERSION",
  "STAGING_ACCOUNT_ADMIN_EXPECTED_SHA",
  "STAGING_APP_DIR",
  "STAGING_SSH_TARGET",
  "STAGING_SSH_CONFIG"
];

export function parseArgs(argv) {
  const options = {
    output: ".env.staging.local",
    ssh: process.env.STAGING_SSH_TARGET ?? null,
    sshConfig: process.env.STAGING_SSH_CONFIG ?? null,
    host: process.env.STAGING_SSH_HOST ?? null,
    user: process.env.STAGING_SSH_USER ?? process.env.USER ?? null,
    baseUrl: process.env.BASE_URL ?? null,
    appDirs: process.env.STAGING_APP_DIR ? [process.env.STAGING_APP_DIR] : ["/opt/vrata", "/opt/noah"]
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    const next = () => {
      const value = argv[index + 1];
      if (!value) throw new Error(`${arg} requires a value`);
      index += 1;
      return value;
    };

    if (arg === "--output") options.output = next();
    else if (arg.startsWith("--output=")) options.output = arg.slice("--output=".length);
    else if (arg === "--ssh") options.ssh = next();
    else if (arg.startsWith("--ssh=")) options.ssh = arg.slice("--ssh=".length);
    else if (arg === "--ssh-config") options.sshConfig = next();
    else if (arg.startsWith("--ssh-config=")) options.sshConfig = arg.slice("--ssh-config=".length);
    else if (arg === "--host") options.host = next();
    else if (arg.startsWith("--host=")) options.host = arg.slice("--host=".length);
    else if (arg === "--user") options.user = next();
    else if (arg.startsWith("--user=")) options.user = arg.slice("--user=".length);
    else if (arg === "--base-url") options.baseUrl = next();
    else if (arg.startsWith("--base-url=")) options.baseUrl = arg.slice("--base-url=".length);
    else if (arg === "--app-dir") options.appDirs = [next()];
    else if (arg.startsWith("--app-dir=")) options.appDirs = [arg.slice("--app-dir=".length)];
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!options.ssh && options.host) {
    if (!options.user) throw new Error("Missing SSH user. Pass --user <user>.");
    options.ssh = `${options.user}@${options.host}`;
  }
  if (!options.ssh) {
    options.sshConfig ??= resolve(process.env.VRATA_STAGE_STATE_DIR ?? resolve(homedir(), ".local/state/vrata-stage"), "platform.ssh_config");
    options.ssh = "stage";
  }
  if (options.sshConfig) options.sshConfig = resolve(options.sshConfig);

  return options;
}

function parseDotenv(content) {
  const values = new Map();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const equalsIndex = normalized.indexOf("=");
    if (equalsIndex <= 0) continue;
    const key = normalized.slice(0, equalsIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    values.set(key, normalized.slice(equalsIndex + 1).trim());
  }

  return values;
}

function readRemoteEnv(options) {
  const remoteScript = String.raw`
set -euo pipefail
env_file=""
app_dir=""
for candidate in "$@"; do
  if [ -f "$candidate/infra/docker/.env.staging" ]; then
    env_file="$candidate/infra/docker/.env.staging"
    app_dir="$candidate"
    break
  fi
done
if [ -z "$env_file" ]; then
  exit 21
fi
sha=$(python3 -B - "$app_dir" <<'PY'
from pathlib import Path
import runpy
import sys

root = Path(sys.argv[1]).resolve()
helper = root.with_name(root.name + "-stage-state") / "bootstrap-tools" / "staging-remote-release.py"
host = runpy.run_path(str(helper))["ReleaseHost"](root)
with host.operation_lock(), host.state.locked(create=False, shared=True):
    sha = host.state.preflight()["release"]["imageSha"]
    host.running_images(sha)
print(sha)
PY
) || exit 22
printf 'STAGING_APP_DIR=%s\nSTAGING_ACCOUNT_ADMIN_EXPECTED_SHA=%s\n' "$app_dir" "$sha"
awk -F= '
  /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
  {
    key=$1
    sub(/^export[[:space:]]+/, "", key)
    gsub(/[[:space:]]/, "", key)
    if (key == "CONTROL_PLANE_ADMIN_TOKEN" || key == "STAGING_ADMIN_TOKEN" || key == "VRATA_APP_DOMAIN" || key == "VRATA_STATE_DOMAIN") {
      print key "=" substr($0, index($0, "=") + 1)
    }
  }
' "$env_file"
`;

  if (options.sshConfig && !existsSync(options.sshConfig)) {
    throw new Error("Staging SSH configuration is missing. Use the config issued by vrata-stage under a platform lease.");
  }
  const result = spawnSync("ssh", stagingSshArgs(options.ssh, options.sshConfig,
    ["sudo", "-n", "bash", "-s", "--", ...options.appDirs]), {
    input: remoteScript,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 1024 * 1024
  });

  if (result.status !== 0) {
    if (result.status === 21) throw new Error("Could not locate the staging environment on the SSH host.");
    if (result.status === 22) throw new Error("Could not verify the accepted staging release against the running images.");
    throw new Error("Could not read staging env over SSH. Check the platform lease, pinned SSH configuration and sudo access.");
  }

  return parseDotenv(result.stdout);
}

export function buildLocalEnv(remoteEnv, options) {
  const adminToken = remoteEnv.get("STAGING_ADMIN_TOKEN") ?? remoteEnv.get("CONTROL_PLANE_ADMIN_TOKEN");
  if (!adminToken) {
    throw new Error("Remote staging env does not contain CONTROL_PLANE_ADMIN_TOKEN/STAGING_ADMIN_TOKEN");
  }

  const appDomain = remoteEnv.get("VRATA_APP_DOMAIN");
  const stateDomain = remoteEnv.get("VRATA_STATE_DOMAIN");
  const baseUrl = options.baseUrl ?? (appDomain ? `https://${appDomain}` : null);
  const assetBaseUrl = stateDomain ? `https://${stateDomain}` : baseUrl;
  if (!baseUrl || !assetBaseUrl) throw new Error("Remote staging public URL is required");

  const appDir = remoteEnv.get("STAGING_APP_DIR");
  const sha = remoteEnv.get("STAGING_ACCOUNT_ADMIN_EXPECTED_SHA");
  if (!appDir?.startsWith("/") || !/^[0-9a-f]{40}$/.test(sha ?? "")) {
    throw new Error("Verified staging application directory and accepted SHA are required");
  }
  const env = new Map([
    ["BASE_URL", baseUrl],
    ["STAGING_ASSET_BASE_URL", assetBaseUrl],
    ["STAGING_ADMIN_TOKEN", adminToken],
    ["STAGING_SCENE_BUNDLE_VERSION", sha],
    ["STAGING_ACCOUNT_ADMIN_EXPECTED_SHA", sha],
    ["STAGING_APP_DIR", appDir],
    ["STAGING_SSH_TARGET", options.ssh]
  ]);
  if (options.sshConfig) env.set("STAGING_SSH_CONFIG", options.sshConfig);
  return env;
}

function renderEnvLine(key, value) {
  if (/^[A-Za-z0-9_./:@-]+$/.test(value)) {
    return `${key}=${value}`;
  }
  return `${key}=${shellQuote(value)}`;
}

function upsertEnvFile(outputPath, values) {
  const absolutePath = resolve(outputPath);
  const existingLines = existsSync(absolutePath) ? readFileSync(absolutePath, "utf8").split(/\r?\n/) : [];
  const written = new Set();
  const resultLines = [];

  for (const rawLine of existingLines) {
    const line = rawLine.trim();
    const equalsIndex = line.indexOf("=");
    const key = equalsIndex > 0 ? line.slice(0, equalsIndex).replace(/^export\s+/, "").trim() : "";
    if (managedKeys.includes(key)) {
      if (values.has(key) && !written.has(key)) {
        resultLines.push(renderEnvLine(key, values.get(key)));
        written.add(key);
      }
    } else if (rawLine !== "" || resultLines.length > 0) {
      resultLines.push(rawLine);
    }
  }

  if (resultLines.length === 0) {
    resultLines.push("# Local staging e2e secrets. Do not commit.");
  }

  for (const key of managedKeys) {
    if (values.has(key) && !written.has(key)) {
      resultLines.push(renderEnvLine(key, values.get(key)));
    }
  }

  const temporary = resolve(dirname(absolutePath), `.env.staging-${randomUUID()}.local`);
  try {
    writeFileSync(temporary, `${resultLines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, absolutePath);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return absolutePath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) try {
  const options = parseArgs(process.argv.slice(2));
  const remoteEnv = readRemoteEnv(options);
  const localEnv = buildLocalEnv(remoteEnv, options);
  const outputPath = upsertEnvFile(options.output, localEnv);
  console.log(`Wrote ${outputPath} (0600)`);
  console.log(`Updated keys: ${Array.from(localEnv.keys()).join(", ")}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
