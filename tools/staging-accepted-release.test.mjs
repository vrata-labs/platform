import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./staging-accepted-release.py", import.meta.url));

function runAssertions(code) {
  return execFileSync("python3", ["-B", "-c", `
import importlib.util, json, subprocess, sys, tempfile
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("accepted", ${JSON.stringify(helper)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
a, b, assets = "a"*40, "b"*40, "c"*40
identity, ip = "d"*64, "203.0.113.10"
def release(image=a, run="123", attempt=1):
    return {"schemaVersion":1,"imageSha":image,"assetSha":assets,"snapshotId":image+"-"+assets,
            "foundationDigests":{name:"registry.example/"+name+"@sha256:"+"e"*64 for name in m.FOUNDATIONS},
            "runId":run,"runAttempt":attempt}
def proof(path, image=a, run="123", attempt=1):
    path.write_text(json.dumps({"schemaVersion":1,"imageSha":image,"runId":run,"runAttempt":attempt,"gate":"passed"}))
def make_snapshot(state, record):
    from staging_scene_files import inventory
    target = state.directory / "snapshots" / record["snapshotId"]
    scene = target / "public/assets/scenes/test-scene"
    scene.mkdir(parents=True)
    (scene / "scene.json").write_text(json.dumps({"sceneId":"test-scene","glbPath":"scene.glb"}))
    (scene / "scene.glb").write_bytes(b"accepted scene bytes")
    (target / "snapshot.json").write_text(json.dumps({"schemaVersion":1,"imageSha":record["imageSha"],"assetSha":record["assetSha"],"scenes":["test-scene"],"files":inventory(target / "public")}))
def rejects(fn, code):
    try: fn()
    except (ValueError, RuntimeError, OSError) as error:
        assert code in str(error), str(error)
    else: raise AssertionError("expected " + code)
with tempfile.TemporaryDirectory() as directory:
    base = Path(directory)
    root = base / "checkout"
    (root / "infra/docker").mkdir(parents=True)
    state = m.AcceptedState(root, base / "state")
    evidence = base / "proof.json"
    ${code.split("\n").join("\n    ")}
print("accepted staging assertions passed")
`], { encoding: "utf8" });
}

test("atomic rename failure preserves the previously accepted release", () => {
  runAssertions(`
state.designate(ip, identity)
state.bind(a, assets)
make_snapshot(state, release())
proof(evidence)
state.publish(release(), evidence, True, ip, identity)
state.bind(b, assets)
next_release = release(b, "124")
make_snapshot(state, next_release)
proof(evidence, b, "124")
with patch.object(m.os, "replace", side_effect=OSError("simulated rename failure")):
    rejects(lambda: state.publish(next_release, evidence), "rename failure")
assert state.preflight()["release"] == release()
assert state.committed(b, "124", 1)["published"] is False
assert not list(state.directory.glob(".staging-state-*"))
`);
});
