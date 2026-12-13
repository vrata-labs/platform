export function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function stagingSshArgs(target, config, remoteCommand) {
  return [
    ...(config ? ["-F", config] : []),
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes",
    "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2",
    "--", target, remoteCommand.map(shellQuote).join(" ")
  ];
}

export function stagingApiExecArgs(env, command) {
  const root = env.STAGING_APP_DIR;
  const target = env.STAGING_SSH_TARGET ??
    (env.STAGING_SSH_USER && env.STAGING_SSH_HOST ? `${env.STAGING_SSH_USER}@${env.STAGING_SSH_HOST}` : null);
  if (!root || !target) {
    throw new Error("Missing staging SSH configuration. Run pnpm staging:e2e:pull-env under a platform lease.");
  }
  return stagingSshArgs(target, env.STAGING_SSH_CONFIG, [
    "sudo", "-n", "docker", "compose", "--env-file", `${root}/infra/docker/.env.staging`,
    "-f", `${root}/infra/docker/compose.staging.yml`, "exec", "-T", "-w", "/app", "api", ...command
  ]);
}
