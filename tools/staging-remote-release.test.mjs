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

test("plugin activation binds the attempt, database, both image pairs and fresh bootstrap evidence", () => {
  const file = fileURLToPath(new URL("./staging-remote-release.py", import.meta.url));
  execFileSync("python3", ["-B", "-c", `
import importlib.util,json,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location("remote",${JSON.stringify(file)})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
candidate,accepted="b"*40,"a"*40
def refused(fn,code):
    try:fn()
    except (ValueError,RuntimeError,OSError) as exc:assert code in str(exc),str(exc)
    else:raise AssertionError(code)
for bootstrap in (False,True):
  with tempfile.TemporaryDirectory() as directory:
    root=Path(directory)/"repo"; (root/"infra/docker").mkdir(parents=True)
    (root/"infra/docker/staging-scene-catalog.json").write_text("{}")
    host=m.ReleaseHost(root)
    host.env=lambda:{"LIVEKIT_NODE_IP":"203.0.113.1","API_IMAGE_REPO":"api","ROOM_STATE_IMAGE_REPO":"state","REMOTE_BROWSER_IMAGE_REPO":"browser"}
    previous=None if bootstrap else {"imageSha":accepted}
    host.preflight=lambda *args:{"release":previous}
    host.state.preflight=lambda *args:{"release":previous}
    host.catalog.prepare=lambda sha:None
    host.catalog.require_room_pages_model_fixture=lambda sha:None
    host.catalog.validate_identity_database=lambda:None
    host.catalog.validate_identity_configuration=lambda:None
    host.catalog.contract=lambda sha:json.loads((Path(m.__file__).parent.parent/"infra/docker/template-rollout.json").read_text())
    host.catalog.minimum_identity_protocol=lambda:2
    host.catalog.schema_state=lambda:{"schema":schema}
    host.running_images=lambda sha:None
    host.raw_rollout=lambda sha:None
    m.prepare_snapshot=m.activate_snapshot=lambda *args:None
    database="123:456";bad=None;executed=[];threshold="1";replacement=None;checkouts=[];grants=[]
    installation="1234:5678";install_ok=True;state_tag=candidate
    volume="test_postgres-data";mounted=volume;label=None;collision=False
    def run(args,quiet=False):
        global schema,label
        if args[:3]==["docker","volume","create"]:
            assert args[-1]==volume and schema=="absent"
            label="previous" if collision else args[-2].split("=")[1]
            return volume
        if args[:3]==["docker","volume","inspect"]:
            assert args[-1]==volume
            return label
        if args[:2]==["docker","inspect"]:
            assert args[-1]=="container"
            return json.dumps([{"Destination":"/var/lib/postgresql/data","Name":mounted}])
        if args[0]=="git":
            if "checkout" in args:checkouts.append(args[-1])
            return "VRATA_STAGING_SCENE_ROOT"
        if "up" in args:
            schema="empty"
            return ""
        if args[0]=="env":
            assert args[1]=="IMAGE_TAG="+candidate
            if "config" in args:return json.dumps({"services":{"api":{"image":"api:"+candidate},
                "room-state":{"image":"state:"+state_tag},"remote-browser":{"image":"browser:"+candidate}}})
            assert "run" in args and "--no-deps" in args and args[args.index("--pull")+1]=="never"
            grant,mount,access=args[args.index("--volume")+1].split(":")
            assert mount=="/run/vrata-plugin-activation.json" and access=="ro"
            grants.append(Path(grant))
            attempt="12-1" if install_ok else "10-1"
            assert json.loads(Path(grant).read_text())=={"database":database,"attempt":attempt,"candidate":candidate,
                "bootstrap":bootstrap,"rollback":None if bootstrap else accepted,"formats":"1,2"}
            if bootstrap:
                assert args[-7:]==["apps/api/dist/plugins/activate-v2.js","--activate-fresh-with-identity-v2",
                                   "--database","123:456","--release",attempt,candidate]
                return json.dumps({"ok":True,"raised":True,"after":2,"installation":installation if install_ok else None})
            assert args[-8:]==["apps/api/dist/plugins/activate-v2.js","--confirm-irreversible","--database","123:456",
                              "--release","12-1",candidate,accepted],args
        else:
            assert bootstrap and "--volume" not in args
            assert args[-6:]==["apps/api/dist/plugins/activate-v2.js","--verify-bootstrap","--database","123:456","--installation","1234:5678"],args
        executed.append(True)
        return json.dumps({"ok":True,"before":2 if bootstrap else 1,"after":2,"raised":not bootstrap,"dryRun":bootstrap})
    def probe(args):
        global database,schema
        if args[-3:]==["config","--format","json"]:
            return json.dumps({"name":"test","volumes":{"postgres-data":{"name":volume}}})
        if args[-1]==m.ROOM_PLUGIN_READER_SQL:return "1"
        if args[-1].startswith("select tableoid"):return installation
        if "pg_control_system()" in args[-1]:
            if "not exists" in args[-1]:
                assert m.catalog.USER_RELATIONS_SQL in args[-1]
                if schema!="empty":return ""
            return database
        if args[-1].startswith("select room_plugin_schema_version"):return threshold
        if args[:2]==["docker","pull"]:
            if replacement:database,schema=replacement
            return ""
        if args[-2]=="{{json .Config.Labels}}":return json.dumps({"io.vrata.room-plugin-formats":"1" if args[-1]==bad else "1,2"})
        if args[-2] in ("{{.Id}}","{{.Image}}"):return "sha256:abc"
        if args[-3:-1]==["ps","-q"]:return "container"
        raise AssertionError(args)
    host.run=run;host.catalog.run=probe
    rollout=lambda:host.rollout(candidate,candidate,"unused","12",1,bootstrap,True,bootstrap)
    activate=lambda:host.activate_room_plugins_v2(candidate,"12",1,bootstrap)
    if bootstrap:
        refused(lambda:host.rollout(candidate,candidate,"unused","12",1,True,True),"requires_identity_v2")
        # A restore interrupted after CREATE SCHEMA public looks empty on an existing volume.
        for schema in ("initialized","empty"):
            refused(rollout,"bootstrap_not_new")
        assert label is None and not grants
        assert not host.attempt_path("12",1).exists()
        schema="absent"
        host.state.directory.mkdir(exist_ok=True)
        active=host.state.directory/"active"
        active.symlink_to("lost-snapshot")
        refused(rollout,"bootstrap_not_new")
        active.unlink()
        collision=True
        refused(rollout,"bootstrap_not_new")
        assert schema=="absent" and not grants
        collision=False
    targets=[candidate] if bootstrap else [accepted,candidate]
    for bad in ["state:"+sha for sha in targets]:
        refused(rollout,"incompatible:room-state")
        assert not host.attempt_path("12",1).exists()
    bad=None
    if bootstrap:
        for replacement in [("999:111","initialized"),("123:456","initialized"),("999:111","empty")]:
            database,schema="123:456","absent"
            refused(rollout,"bootstrap_not_new" if replacement[1]=="initialized" else "activation_mismatch")
            assert not host.attempt_path("12",1).exists() and not checkouts
        database,schema,replacement="123:456","absent",None
        def restore(*args):
            global schema
            schema="initialized"
        def unexpected_switch(*args):
            raise AssertionError("unexpected switch")
        m.prepare_snapshot=restore
        m.activate_snapshot=unexpected_switch
        refused(lambda:host.rollout(candidate,candidate,"unused","11",1,True,True,True),"bootstrap_not_new")
        assert not (host.attempt_path("11",1)/"plugin-activation.json").exists()
        schema="absent"
        m.prepare_snapshot=m.activate_snapshot=lambda *args:None
        mounted="restored"
        refused(rollout,"bootstrap_not_new")
        mounted=volume
        schema="absent"
        contract=host.catalog.contract
        host.catalog.contract=lambda sha:{}
        refused(rollout,"identity_rollback_below_boundary_forbidden")
        host.catalog.contract=contract
        schema="absent"
        state_tag=accepted
        refused(rollout,"runtime_image_mismatch")
        state_tag=candidate
        schema="absent"
        host.state.preflight=lambda *args:{"release":{"imageSha":accepted}}
        refused(rollout,"previous_state_changed")
        host.state.preflight=lambda *args:{"release":previous}
        assert not grants
        schema="absent"
        install_ok=False
        refused(lambda:host.rollout(candidate,candidate,"unused","10",1,True,True,True),"bootstrap_unconfirmed")
        assert not (host.attempt_path("10",1)/"plugin-activation.json").exists()
        install_ok=True
        refused(rollout,"bootstrap_not_new")
        schema="absent"
    rollout()
    refused(rollout,"attempt_reused")
    refused(lambda:host.activate_room_plugins_v2(candidate,"12",2,bootstrap),"previous.json")
    host.catalog.minimum_identity_protocol=lambda:1
    refused(activate,"requires_identity_v2")
    host.catalog.minimum_identity_protocol=lambda:2
    if not bootstrap:
        saved=previous; previous=None
        refused(activate,"previous_state_changed")
        refused(lambda:host.activate_room_plugins_v2(candidate,"12",1,True),"previous_state_changed")
        previous=saved
    database="123:789"
    refused(activate,"activation_mismatch")
    database="123:456"
    if bootstrap:
        # A restore after successful rollout keeps the cluster and database IDs.
        installation="7654:3210"
        refused(activate,"bootstrap_unconfirmed")
        installation="1234:5678"
        path=host.attempt_path("12",1)/"plugin-activation.json"
        proof=path.read_text()
        path.write_text(json.dumps({**json.loads(proof),"installation":None}))
        refused(activate,"bootstrap_unconfirmed")
        path.write_text(proof)
    for bad in [service+":"+sha for sha in targets for service in ("api","state")]:
        refused(activate,"incompatible")
    assert not executed
    bad=None
    refused(activate,"activation_unconfirmed")
    threshold="2"
    assert activate()["rollbackTarget"]==(None if bootstrap else accepted)
    assert len(executed)==2
    assert len(set(grants))==2 and not any(path.exists() for path in grants)
    if bootstrap:
        # A later acceptance may have lost both its manifest and legacy SHA.
        host.catalog.marker=lambda:candidate
        refused(activate,"bootstrap_not_new")
        host.catalog.marker=lambda:None
        host.state.committed=lambda *args:{"published":False}
        assert host.rollback(candidate,"12",1)["rollback"]=="no_previous_release"
        refused(activate,"activation_mismatch")
        host.catalog.marker=lambda:candidate
        refused(activate,"bootstrap_not_new")
        assert len(executed)==2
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
