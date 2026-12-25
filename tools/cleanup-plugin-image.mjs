import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const name = process.argv[2];
if (!/^vrata-plugin-check-[0-9a-f-]{36}$/.test(name)) throw new Error("invalid plugin check name");
const image = `vrata-room-state:${name}`;

function docker(args) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", timeout: 30000 }).trim();
}

async function remove(list, args, onConflict) {
  let pending;
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!docker(list)) return;
    // Docker's --rm may already own removal. Wait for disappearance before untagging.
    if (!pending) {
      try {
        docker(args);
        return;
      } catch (error) {
        if (/removal .*in progress/i.test(error.stderr)) pending = error;
        else if (/conflict/i.test(error.stderr)) await onConflict?.();
        else if (!/no such (container|image)/i.test(error.stderr)) throw error;
      }
    }
    await delay(100);
  }
  if (docker(list)) throw pending ?? new Error(`docker ${args.join(" ")} still in conflict`);
}

function removeContainer() {
  return remove(["ps", "-aq", "--filter", `name=^/${name}$`], ["rm", "-f", name]);
}

try {
  await removeContainer();
} finally {
  // The daemon can finish creating the container after the cancelled client's first ps.
  await remove(["image", "ls", "-q", image], ["image", "rm", image], removeContainer);
  // With another tag, untagging succeeds even if that late container still exists.
  await removeContainer();
}
