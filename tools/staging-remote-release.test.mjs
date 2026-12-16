import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ROOM_PLUGIN_READER_SQL } from "./identity-rollback-guard.mjs";

test("remote failure distinguishes bootstrap, accepted rollback and post-commit metadata repair", () => {
  const file = fileURLToPath(new URL("./staging-remote-release.py", import.meta.url));
  const output = execFileSync("python3", ["-B", "-c", `
import importlib.util,tempfile,json
from pathlib import Path
spec=importlib.util.spec_from_file_location("remote",${JSON.stringify(file)})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def rejects(fn,code):
    try:fn()
    except (ValueError,RuntimeError,OSError) as e:assert code in str(e),str(e)
    else:raise AssertionError("expected "+code)
a,b,x="a"*40,"b"*40,"c"*40
record={"schemaVersion":1,"imageSha":a,"assetSha":x,"snapshotId":a+"-"+x,
        "foundationDigests":{n:"example/"+n+"@sha256:"+"d"*64 for n in m.accepted.FOUNDATIONS},
        "runId":"1","runAttempt":1}
with tempfile.TemporaryDirectory() as directory:
    root=Path(directory)/"checkout";(root/"infra/docker").mkdir(parents=True)
    host=m.ReleaseHost(root); calls=[]
    host.run=lambda args,quiet=False:calls.append(args) or ""
    host.raw_rollout=lambda image:calls.append(["rollout",image])
    m.catalog.CatalogHost.prepare=lambda self,image:calls.append(["prepare",image])
    assert m.ROOM_PLUGIN_READER_SQL == ${JSON.stringify(ROOM_PLUGIN_READER_SQL)}
    host.env=lambda:{"API_IMAGE_REPO":"registry/api","ROOM_STATE_IMAGE_REPO":"registry/state"}
    required="2"
    formats={"api":"1,2","state":"1"}
    def probe(args):
        if args[-1]==m.ROOM_PLUGIN_READER_SQL:
            if required is None:raise RuntimeError("postgres_unavailable")
            return required
        assert args[:3]==["docker","image","inspect"] and args[-1].endswith(":"+a)
        name=args[-1].split("/")[1].split(":")[0]
        return json.dumps({"io.vrata.room-plugin-formats":formats[name]})
    host.catalog.run=probe
    m.activate_snapshot=lambda state,image,asset:calls.append(["assets",image,asset])
    assert host.rollback(b,"2",1)=={"rollback":"not_started"}
    assert calls==[]
    attempt=host.attempt_path("2",1);attempt.mkdir(parents=True)
    (attempt/"previous.json").write_text("null")
    assert host.rollback(b,"2",1)=={"rollback":"no_previous_release","bootstrap":True}
    assert calls==[]
    (host.state.directory/"accepted-release.json").write_text(json.dumps(record))
    (attempt/"previous.json").write_text(json.dumps(record))
    rejects(lambda:host.rollback(b,"2",1),"incompatible:room-state")
    formats["state"]="1,2"
    for required,code in [("3","invalid_format"),("","invalid_format"),(None,"postgres_unavailable")]:
        rejects(lambda:host.rollback(b,"2",1),code)
    assert calls==[["prepare",a]]*4
    required="2"
    result=host.rollback(b,"2",1)
    assert result["imageSha"]==a and result["assetSha"]==x
    assert ["prepare",a] in calls and ["assets",a,x] in calls and ["rollout",a] in calls
    assert not any("down" in args for args in calls),"rollback must not remove volumes"
    assert host.state.manifest()==record
    calls.clear()
    committed=dict(record,imageSha=b,snapshotId=b+"-"+x,runId="2")
    host.state.manifest_path.write_text(json.dumps(committed))
    rejects(lambda:host.rollback(b,"2",1),"committed_metadata_repair_required")
    assert calls==[]
    assert host.rollback(b,"2",2)=={"rollback":"not_started"}
    second=host.attempt_path("2",2);second.mkdir(parents=True)
    (second/"previous.json").write_text(json.dumps(record))
    rejects(lambda:host.rollback(b,"2",2),"previous_state_changed")
    assert calls==[]
    with __import__("unittest.mock").mock.patch.object(host.state,"manifest",side_effect=PermissionError("unreadable")):
        rejects(lambda:host.rollback(b,"2",1),"unreadable")
    assert calls==[]
print("remote rollback assertions passed")
`], { encoding: "utf8" });
  assert.match(output, /remote rollback assertions passed/);
});

test("candidate readers are pulled and checked before checkout, while accepted preflight is read-only", () => {
  const file = fileURLToPath(new URL("./staging-remote-release.py", import.meta.url));
  execFileSync("python3", ["-B", "-c", `
import importlib.util,json,tempfile
from contextlib import nullcontext
spec=importlib.util.spec_from_file_location("remote",${JSON.stringify(file)})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as root:
    host=m.ReleaseHost(root)
    a,b="a"*40,"b"*40
    host.env=lambda:{"LIVEKIT_NODE_IP":"203.0.113.10","API_IMAGE_REPO":"registry/api","ROOM_STATE_IMAGE_REPO":"registry/state"}
    host.state.locked=lambda **kwargs:nullcontext()
    host.state.manifest=lambda:{"imageSha":a}
    host.state.preflight=lambda *args:{"release":host.state.manifest()}
    host.state.binding=lambda image:None
    host.catalog.guard_accepted=lambda image:None
    m.catalog.CatalogHost.prepare=lambda self,target:None
    pulls=[]
    def run(args):
        if args[-1]==m.ROOM_PLUGIN_READER_SQL:return "2"
        if args[:2]==["docker","pull"]:pulls.append(args[-1]);return ""
        assert args[:3]==["docker","image","inspect"]
        return "{}" if args[-1]=="registry/api:"+b else json.dumps({"io.vrata.room-plugin-formats":"1,2"})
    host.catalog.run=run
    def git(args,quiet=False):
        assert args[3] in ("fetch","show")
        return "VRATA_STAGING_SCENE_ROOT"
    host.run=git
    try:host.rollout(b,b,"unused","2",1)
    except ValueError as error:assert str(error)=="staging_room_plugin_incompatible:api",str(error)
    else:raise AssertionError("incompatible candidate accepted")
    assert pulls==["registry/api:"+b]
    assert not host.attempt_path("2",1).exists()
`], { encoding: "utf8" });
});

test("bootstrap checks both readers before recording an attempt, checkout and scene activation", () => {
  const file = fileURLToPath(new URL("./staging-remote-release.py", import.meta.url));
  execFileSync("python3", ["-B", "-c", `
import importlib.util,json,tempfile
from unittest.mock import Mock
spec=importlib.util.spec_from_file_location("remote",${JSON.stringify(file)})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
sha="b"*40
api,state="registry/api:"+sha,"registry/state:"+sha
for schema in ("absent","empty"):
    with tempfile.TemporaryDirectory() as root:
        host=m.ReleaseHost(root)
        host.preflight=lambda image,bootstrap:{"release":None}
        host.env=lambda:{"LIVEKIT_NODE_IP":"203.0.113.10","API_IMAGE_REPO":"registry/api","ROOM_STATE_IMAGE_REPO":"registry/state"}
        host.catalog.schema_state=lambda:{"schema":schema}
        calls=[]
        def git(args,quiet=False):
            calls.append(args[3])
            return "VRATA_STAGING_SCENE_ROOT"
        def probe(args):
            if args[:2]==["docker","pull"]:
                calls.append(("pull",args[-1]))
                return ""
            assert args[:3]==["docker","image","inspect"],args
            calls.append(("inspect",args[-1]))
            return json.dumps({"io.vrata.room-plugin-formats":"1" if args[-1]==api else state_format})
        host.run=git
        host.catalog.run=probe
        m.accepted.atomic_write=lambda *args:calls.append("attempt")
        m.read_json=lambda path:{}
        m.prepare_snapshot=lambda *args:calls.append("prepare")
        m.activate_snapshot=lambda *args:calls.append("activate")
        m.subprocess.run=Mock(return_value=Mock(returncode=0))
        checks=["fetch","show",("pull",api),("inspect",api),("pull",state),("inspect",state)]
        state_format="3"
        try:host.rollout(sha,sha,"unused","1",1,bootstrap=True)
        except ValueError as error:assert str(error)=="staging_room_plugin_incompatible:room-state",str(error)
        else:raise AssertionError("incompatible bootstrap accepted: "+schema)
        assert calls==checks,calls
        assert not host.attempt_path("1",1).exists()
        m.subprocess.run.assert_not_called()
        calls.clear()
        state_format="1,2"
        host.rollout(sha,sha,"unused","1",1,bootstrap=True)
        assert calls==checks+["attempt","checkout","prepare","activate"],calls
        m.subprocess.run.assert_called_once()
        env=m.subprocess.run.call_args.kwargs["env"]
        assert json.loads(env["VRATA_CHECKED_PLUGIN_IMAGES"])=={"api":api,"room-state":state}
`], { encoding: "utf8" });
});

test("read-only host preflight refuses an accepted rollback target incompatible with the live identity boundary", () => {
  const file = fileURLToPath(new URL("./staging-remote-release.py", import.meta.url));
  execFileSync("python3", ["-B", "-c", `
import importlib.util,tempfile
from contextlib import nullcontext
spec=importlib.util.spec_from_file_location("remote",${JSON.stringify(file)})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory() as root:
    host=m.ReleaseHost(root);calls=[]
    host.env=lambda:{"LIVEKIT_NODE_IP":"203.0.113.10","VRATA_STAGING_PUBLIC_IP":"203.0.113.10"}
    host.state.locked=lambda **kwargs:nullcontext()
    host.state.preflight=lambda *args:{"release":{"imageSha":"a"*40}}
    host.state.binding=lambda image:None
    host.catalog.guard_accepted=lambda image:calls.append(("accepted",image))
    def refused(image):
        calls.append(("rollback-preflight",image))
        raise ValueError("room_record_rollback_requires_reader2")
    host.catalog.prepare=refused
    try:host.preflight("b"*40)
    except ValueError as error:assert str(error)=="room_record_rollback_requires_reader2"
    else:raise AssertionError("unsafe recovery target accepted")
    assert calls==[("accepted","a"*40),("rollback-preflight","a"*40)]
`], { encoding: "utf8" });
});
