import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, "../../..");
const startScriptPath = resolve(currentDir, "../start.sh");

interface FakeStartHarness {
  root: string;
  binDir: string;
  runtimeDir: string;
  stateDir: string;
  xvfbLog: string;
  run: (extraEnv?: Record<string, string>) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  cleanup: () => Promise<void>;
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

async function createHarness(scripts: {
  xvfb: string;
  xdpyinfo: string;
  node?: string;
}): Promise<FakeStartHarness> {
  const root = await mkdtemp(join(tmpdir(), "vrata-rb-start-test-"));
  const binDir = join(root, "bin");
  const runtimeDir = join(root, "runtime");
  const stateDir = join(root, "state");
  const xvfbLog = join(root, "xvfb.log");
  await writeFile(join(root, "marker"), "keep", "utf8");

  const { mkdir } = await import("node:fs/promises");
  await mkdir(binDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  await writeExecutable(join(binDir, "Xvfb"), scripts.xvfb);
  await writeExecutable(join(binDir, "xdpyinfo"), scripts.xdpyinfo);
  await writeExecutable(
    join(binDir, "pulseaudio"),
    "#!/bin/sh\nexit 0\n"
  );
  await writeExecutable(
    join(binDir, "pactl"),
    "#!/bin/sh\nexit 0\n"
  );
  await writeExecutable(
    join(binDir, "node"),
    scripts.node ??
      `#!/bin/sh
printf '%s\n' "$DISPLAY" > "$TEST_STATE_DIR/node-display"
printf '%s\n' "$PULSE_SINK" > "$TEST_STATE_DIR/node-pulse-sink"
printf '%s\n' "$PULSE_SOURCE" > "$TEST_STATE_DIR/node-pulse-source"
printf '%s\n' "$*" > "$TEST_STATE_DIR/node-args"
exit 0
`
  );

  async function killRecordedXvfb(): Promise<void> {
    try {
      const raw = (await readFile(join(stateDir, "xvfb-pid"), "utf8")).trim();
      const pid = Number.parseInt(raw, 10);
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Process already exited.
        }
      }
    } catch {
      // No Xvfb pid recorded.
    }
  }

  return {
    root,
    binDir,
    runtimeDir,
    stateDir,
    xvfbLog,
    run(extraEnv = {}) {
      return new Promise((resolveRun, rejectRun) => {
        const child = spawn("/bin/sh", [startScriptPath], {
          cwd: repoRoot,
          env: {
            PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            XDG_RUNTIME_DIR: runtimeDir,
            REMOTE_BROWSER_XVFB_LOG: xvfbLog,
            REMOTE_BROWSER_DISPLAY_WAIT_ATTEMPTS: "25",
            REMOTE_BROWSER_DISPLAY_WAIT_INTERVAL_SECONDS: "0.02",
            REMOTE_BROWSER_XDPYINFO_TIMEOUT_SECONDS: "1",
            TEST_STATE_DIR: stateDir,
            ...extraEnv
          }
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", rejectRun);
        child.on("close", (code) => {
          resolveRun({ code, stdout, stderr });
        });
      });
    },
    async cleanup() {
      await killRecordedXvfb();
      await rm(root, { recursive: true, force: true });
    }
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("start.sh selects display via Xvfb -displayfd, waits for delayed xdpyinfo readiness, and launches node with actual DISPLAY", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "$$" > "$TEST_STATE_DIR/xvfb-pid"
printf '%s\n' "$*" > "$TEST_STATE_DIR/xvfb-args"
displayfd=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-displayfd" ]; then
    displayfd="$arg"
    break
  fi
  prev="$arg"
done
if [ -z "$displayfd" ]; then
  echo "missing -displayfd" >&2
  exit 2
fi
sleep 0.06
eval "printf '17\\n' >&$displayfd"
exec sleep 30
`,
    xdpyinfo: `#!/bin/sh
printf '%s\n' "$*" >> "$TEST_STATE_DIR/xdpyinfo-calls"
count_file="$TEST_STATE_DIR/xdpyinfo-count"
count=0
if [ -f "$count_file" ]; then
  count=$(cat "$count_file")
fi
count=$((count + 1))
echo "$count" > "$count_file"
if [ "$count" -lt 3 ]; then
  exit 1
fi
exit 0
`
  });

  try {
    // Unrelated private sentinel file simulates an existing lock-like artifact that must stay untouched.
    const sentinel = join(harness.runtimeDir, "unrelated-lock");
    await writeFile(sentinel, "do-not-delete", "utf8");

    const result = await harness.run({
      REMOTE_BROWSER_VIEWPORT_WIDTH: "1440",
      REMOTE_BROWSER_VIEWPORT_HEIGHT: "900"
    });

    assert.equal(result.code, 0, `expected exit 0, stderr=${result.stderr}`);
    const xvfbArgs = (await readFile(join(harness.stateDir, "xvfb-args"), "utf8")).trim();
    assert.match(xvfbArgs, /-displayfd 3/);
    assert.match(xvfbArgs, /-nolisten tcp/);
    assert.match(xvfbArgs, /-screen 0 1440x900x24/);
    assert.doesNotMatch(xvfbArgs, /(^|\s):99(\s|$)/);

    const xdpyinfoCalls = (await readFile(join(harness.stateDir, "xdpyinfo-calls"), "utf8")).trim().split("\n");
    assert.equal(xdpyinfoCalls.length, 3);
    for (const line of xdpyinfoCalls) {
      assert.equal(line, "-display :17");
    }

    assert.equal((await readFile(join(harness.stateDir, "node-display"), "utf8")).trim(), ":17");
    assert.equal((await readFile(join(harness.stateDir, "node-pulse-sink"), "utf8")).trim(), "vrata_browser_audio");
    assert.equal((await readFile(join(harness.stateDir, "node-pulse-source"), "utf8")).trim(), "vrata_browser_audio_input");
    assert.equal((await readFile(join(harness.stateDir, "node-args"), "utf8")).trim(), "apps/remote-browser/dist/index.js");

    const runtimeEntries = await readdir(harness.runtimeDir);
    assert.equal(runtimeEntries.some((entry) => entry.startsWith("xvfb-display.")), false);
    assert.equal(await readFile(sentinel, "utf8"), "do-not-delete");
  } finally {
    await harness.cleanup();
  }
});

test("start.sh fails without launching node when Xvfb exits before reporting a display", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "simulated Xvfb crash" >&2
exit 1
`,
    xdpyinfo: "#!/bin/sh\nexit 0\n"
  });

  try {
    const result = await harness.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Xvfb exited before reporting a display/);
    const stateEntries = await readdir(harness.stateDir);
    assert.equal(stateEntries.includes("node-display"), false);
    const runtimeEntries = await readdir(harness.runtimeDir);
    assert.equal(runtimeEntries.some((entry) => entry.startsWith("xvfb-display.")), false);
  } finally {
    await harness.cleanup();
  }
});

test("start.sh rejects invalid displayfd output, stops its own Xvfb, and does not launch node", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "$$" > "$TEST_STATE_DIR/xvfb-pid"
printf 'not-a-number\n' >&3
exec sleep 30
`,
    xdpyinfo: "#!/bin/sh\nexit 0\n"
  });

  try {
    const result = await harness.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /invalid display number/);
    const stateEntries = await readdir(harness.stateDir);
    assert.equal(stateEntries.includes("node-display"), false);
    const xvfbPid = Number.parseInt((await readFile(join(harness.stateDir, "xvfb-pid"), "utf8")).trim(), 10);
    assert.equal(isProcessAlive(xvfbPid), false);
    const runtimeEntries = await readdir(harness.runtimeDir);
    assert.equal(runtimeEntries.some((entry) => entry.startsWith("xvfb-display.")), false);
  } finally {
    await harness.cleanup();
  }
});

test("start.sh fails on displayfd timeout, stops its own Xvfb, and does not launch node", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "$$" > "$TEST_STATE_DIR/xvfb-pid"
exec sleep 30
`,
    xdpyinfo: "#!/bin/sh\nexit 0\n"
  });

  try {
    const result = await harness.run({
      REMOTE_BROWSER_DISPLAY_WAIT_ATTEMPTS: "5",
      REMOTE_BROWSER_DISPLAY_WAIT_INTERVAL_SECONDS: "0.02"
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /timed out waiting for Xvfb/);
    const stateEntries = await readdir(harness.stateDir);
    assert.equal(stateEntries.includes("node-display"), false);
    const xvfbPid = Number.parseInt((await readFile(join(harness.stateDir, "xvfb-pid"), "utf8")).trim(), 10);
    assert.equal(isProcessAlive(xvfbPid), false);
  } finally {
    await harness.cleanup();
  }
});

test("start.sh fails on xdpyinfo readiness timeout, stops its own Xvfb, and does not launch node", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "$$" > "$TEST_STATE_DIR/xvfb-pid"
printf '23\n' >&3
exec sleep 30
`,
    xdpyinfo: "#!/bin/sh\nexit 1\n"
  });

  try {
    const result = await harness.run({
      REMOTE_BROWSER_DISPLAY_WAIT_ATTEMPTS: "5",
      REMOTE_BROWSER_DISPLAY_WAIT_INTERVAL_SECONDS: "0.02"
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /timed out verifying DISPLAY=:23 with xdpyinfo/);
    const stateEntries = await readdir(harness.stateDir);
    assert.equal(stateEntries.includes("node-display"), false);
    const xvfbPid = Number.parseInt((await readFile(join(harness.stateDir, "xvfb-pid"), "utf8")).trim(), 10);
    assert.equal(isProcessAlive(xvfbPid), false);
  } finally {
    await harness.cleanup();
  }
});

test("start.sh fails fast when Xvfb exits during xdpyinfo verification", async () => {
  const harness = await createHarness({
    xvfb: `#!/bin/sh
echo "$$" > "$TEST_STATE_DIR/xvfb-pid"
printf '29\\n' >&3
sleep 0.03
exit 1
`,
    xdpyinfo: "#!/bin/sh\nexit 1\n"
  });

  try {
    const result = await harness.run({
      REMOTE_BROWSER_DISPLAY_WAIT_ATTEMPTS: "25",
      REMOTE_BROWSER_DISPLAY_WAIT_INTERVAL_SECONDS: "0.02"
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Xvfb exited while verifying DISPLAY=:29/);
    const stateEntries = await readdir(harness.stateDir);
    assert.equal(stateEntries.includes("node-display"), false);
  } finally {
    await harness.cleanup();
  }
});
