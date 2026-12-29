import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

for (const [signal, status, scenario] of [
  ["TERM", 143, "child-only"], ["TERM", 143, "parent-only"],
  ["TERM", 143, "normal"], ["INT", 130, "conflict"], ["TERM", null, "slow"],
  ["INT", 130, "late"], ["INT", 130, "late-tagged"]
]) {
  test(`SIG${signal} during docker run removes this check's container and image (${scenario})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "plugin-image-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const log = join(dir, "calls");
    await writeFile(join(dir, "docker"), `#!/bin/sh
echo "$*" >> "$LOG"
case "$1 $2" in
  run*)
    /bin/cat >/dev/null
    case "$SCENARIO" in
      child-only) kill -${signal} "$$" ;;
      parent-only) kill -${signal} "$PPID" ;;
      *) kill -${signal} ${signal === "TERM" ? "0" : '"$PPID"'} ;;
    esac
    exec /bin/sleep 10 ;;
  ps*)
    if [ "${scenario.startsWith("late")}" = true ] && [ ! -f "$LOG.created" ]; then
      : > "$LOG.created"
      exit 0
    fi
    if [ ! -f "$LOG.gone" ]; then echo id; fi
    if [ -f "$LOG.removing" ]; then : > "$LOG.gone"; fi ;;
  rm*)
    if [ "$SCENARIO" = slow ]; then /bin/sleep 1.15; fi
    if [ "$SCENARIO" = conflict ]; then
      : > "$LOG.removing"
      echo "Conflict: removal already in progress" >&2
      exit 1
    fi
    : > "$LOG.gone" ;;
  "image ls") echo id ;;
  "image rm")
    if [ "$SCENARIO" = late ] && [ ! -f "$LOG.gone" ]; then
      echo "Conflict: image is being used" >&2
      exit 1
    fi
    if [ "$SCENARIO" = conflict ] && [ ! -f "$LOG.gone" ]; then exit 1; fi
    if [ "$SCENARIO" = conflict ] && [ ! -f "$LOG.retried" ]; then
      : > "$LOG.retried"
      echo "Conflict: image is being used" >&2
      exit 1
    fi
    echo removed >> "$LOG" ;;
esac
`, { mode: 0o700 });
    // Isolate the process group: TERM targets the whole group, INT only the parent.
    const child = spawn(process.execPath, [fileURLToPath(new URL("./check-plugin-image.mjs", import.meta.url))], {
      detached: true, stdio: "ignore", timeout: 5000, killSignal: "SIGKILL",
      env: { PATH: dir, LOG: log, SCENARIO: scenario }
    });
    const closed = once(child, "close");
    async function waitForCall(text) {
      for (let i = 0; i < 100; i++) {
        const calls = await readFile(log, "utf8").catch(() => "");
        if (calls.includes(text)) return;
        await delay(20);
      }
      assert.fail(`Missing Docker call: ${text}`);
    }
    if (scenario === "slow") {
      await waitForCall("run --rm");
      await delay(1000);
      process.kill(-child.pid, "SIGKILL");
    }
    const result = await closed;
    if (scenario === "slow") await waitForCall("removed\nps ");
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    const [, image, name] = calls[0].match(/-t (vrata-room-state:(\S+)) /);
    assert.ok(calls[1].includes(`--name ${name} `));
    const lookup = `ps -aq --filter name=^/${name}$`;
    if (scenario === "late-tagged") {
      // Another tag keeps the image alive, so untagging succeeds despite the late container.
      assert.deepEqual(calls.slice(2), [
        lookup, `image ls -q ${image}`, `image rm ${image}`, "removed", lookup, `rm -f ${name}`
      ]);
    } else {
      assert.deepEqual(calls.slice(-2), ["removed", lookup]);
      if (scenario === "late") {
        assert.deepEqual(calls.filter(line => line.startsWith("ps ")), Array(3).fill(lookup));
      }
      assert.deepEqual(calls.filter(line => /^(image )?rm /.test(line)), [
        ...(scenario === "late" ? [`image rm ${image}`] : []),
        `rm -f ${name}`, `image rm ${image}`, ...(scenario === "conflict" ? [`image rm ${image}`] : [])
      ]);
    }
    assert.deepEqual(result, [status, scenario === "slow" ? "SIGKILL" : null]);
  });
}
