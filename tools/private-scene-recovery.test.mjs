import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const tools = fileURLToPath(new URL("./", import.meta.url));

// Same real AcceptedState + scene fixtures as staging-scene-files.test.mjs.
// Only Docker/database export is substituted; no source Git, S3, or host proof
// is fabricated by production recovery code.
const fixture = `
import sys,importlib.util,tempfile,json,shutil,subprocess,os,fcntl
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,${JSON.stringify(tools)})
from staging_scene_files import prepare_snapshot,activate_snapshot,verify_snapshot,prune_snapshots,inventory
def load(name):
    spec=importlib.util.spec_from_file_location(name,Path(${JSON.stringify(tools)})/(name+".py"))
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
m=load("private-scene-recovery");backup=load("backup-staging")
def rejects(fn,code):
    try:fn()
    except (ValueError,RuntimeError,OSError) as error:assert code in str(error),(code,str(error))
    else:raise AssertionError("expected "+code)
def write(path,value):path.write_text(json.dumps(value,sort_keys=True)+"\\n")
def setup(base):
    root=base/"checkout";(root/"infra/docker").mkdir(parents=True)
    state=m.accepted.AcceptedState(root);state.designate("203.0.113.1")
    source=base/"source";scene=source/"scenes/sense-test";scene.mkdir(parents=True)
    write(source/"manifest.json",{"schemaVersion":1,"scenesRoot":"scenes","scenes":[{"sceneDir":"sense-test"}]})
    write(scene/"scene.json",{"sceneId":"sense-test","glbPath":"scene.glb"})
    catalog={"rooms":[{"sceneId":"sense-test","versioned":True}]}
    images=[char*40 for char in "abcd"];assets=[char*40 for char in "1234"]
    for index,(image,asset) in enumerate(zip(images,assets)):
        (scene/"scene.glb").write_bytes(("original "+image).encode())
        pointers=None if index!=3 else {"schemaVersion":1,"rooms":[{"sceneBundleUrl":
            "https://state.stage.invalid/assets/scenes/sense-test/"+images[1]+"/scene.json"}]}
        prepare_snapshot(state,source,image,asset,catalog,pointers);activate_snapshot(state,image,asset)
        proof=base/"fixture-gate.json"
        write(proof,{"schemaVersion":1,"imageSha":image,"runId":str(index+1),"runAttempt":1,"gate":"passed"})
        record={"schemaVersion":1,"imageSha":image,"assetSha":asset,"snapshotId":image+"-"+asset,
            "foundationDigests":{n:"registry.invalid/"+n+"@sha256:"+"f"*64 for n in m.accepted.FOUNDATIONS},
            "runId":str(index+1),"runAttempt":1}
        record["foundationDigests"].update({"minio":backup.minio.PINNED_MINIO,"minio-bootstrap":backup.minio.PINNED_MC})
        state.publish(record,proof,bootstrap=index==0,public_ip="203.0.113.1")
        if index==0:(root/"infra/docker/.template-wave2-rollback-sha").write_text(image)
    prune_snapshots(state)
    assert not (state.directory/"snapshots"/(images[1]+"-"+assets[1])).exists()
    output=base/"backup";(output/"minio").mkdir(parents=True)
    shutil.copyfile(state.manifest_path,output/"accepted-release.json")
    (output/"minio/objects.jsonl").write_text("")
    template=json.dumps({"roomConfig":{"sceneBundleUrl":"/assets/scenes/sense-test/"+images[2]+"/scene.json"}})
    (output/"postgres.sql").write_text(
        "COPY public.other_table (value) FROM stdin;\\nignored\\n\\\\.\\n"
        "COPY public.rooms (room_id, scene_bundle_url, template_snapshot) FROM stdin;\\n"
        "legacy\\thttps://state.stage.invalid/assets/scenes/sense-test/"+images[1]+"/scene.json\\t"+template+"\\n"
        "unversioned\\t/assets/scenes/sense-test/scene.json\\t\\\\N\\n"
        "public\\t/assets/scenes/public-personal-v1/scene.json\\t\\\\N\\n"
        "null\\t\\\\N\\t\\\\N\\n\\\\.\\n")
    command=["node","--input-type=module","-e",
        'import {createBackupManifest} from '+json.dumps(str(Path(${JSON.stringify(tools)})/"backup-restore.mjs"))+
        ';import{writeFileSync}from"node:fs";const dir=process.argv[1];writeFileSync(dir+"/manifest.json",JSON.stringify(await createBackupManifest({backupDir:dir,source:{imageTag:process.argv[2]}})));',
        str(output),images[-1]]
    subprocess.run(command,check=True,capture_output=True)
    (root/"infra/docker/.env.staging").write_text("IMAGE_TAG="+images[-1]+"\\nAPI_IMAGE_REPO=registry.invalid/api\\n")
    return root,state,source,output,images,assets
def attach(state,output):
    with backup.remote.ReleaseHost(state.root).operation_lock(),state.locked(create=False,shared=True):
        return m.attach(state,output,m.metadata(state))
def resign(output):
    path=output/m.NAMESPACE;record=json.loads((path/"recovery.json").read_text())
    record["files"]=[e for e in inventory(path) if e["path"]!="recovery.json"];write(path/"recovery.json",record)
    manifest=json.loads((output/"manifest.json").read_text())
    manifest["artifacts"]=[e for e in manifest["artifacts"] if e["kind"]!=m.KIND]
    manifest["artifacts"] += [dict(e,path=m.NAMESPACE+"/"+e["path"],kind=m.KIND) for e in inventory(path)]
    write(output/"manifest.json",manifest)
def protected(state):
    return state.manifest_path.read_bytes(),(state.directory/"active").readlink(),state.legacy_path.read_bytes()
def docker(command,root):
    if command[:2]==["docker","inspect"]:
        service=command[-1]
        return {"api-container":"registry.invalid/api:"+("d"*40),"minio-container":backup.minio.PINNED_MINIO,
                "minio-bootstrap-container":backup.minio.PINNED_MC}[service]
    service=command[-1];return service+"-container"
`;

function run(body) {
  return execFileSync("python3", ["-B", "-c", fixture + "\n" + body], { encoding: "utf8", timeout: 60000 });
}

test("restore never replaces live accepted state, rejects partial outer artifacts, and removes failed copy candidates", () => {
  run(`
with tempfile.TemporaryDirectory() as directory:
    base=Path(directory);root,state,source,output,images,assets=setup(base);attach(state,output)
    before=protected(state)
    rejects(lambda:m.restore(output,state.directory),"output_not_empty")
    assert protected(state)==before
    destination=base/"restored";destination.mkdir()
    copy=m.copy_private
    def interrupted(source,target):
        copy(source,target);raise OSError("injected_copy_failure")
    with patch.object(m,"copy_private",side_effect=interrupted):
        rejects(lambda:m.restore(output,destination),"injected_copy_failure")
    assert not list(destination.iterdir()) and not list(base.glob(".private-scene-recovery-*"))
    assert protected(state)==before
    # Even a change after the initial verification cannot publish stale copied bytes.
    original=(output/m.NAMESPACE/"recovery.json").read_bytes()
    def changed(source,target):
        copy(source,target);(output/m.NAMESPACE/"recovery.json").write_bytes(b"tampered after copy")
    with patch.object(m,"copy_private",side_effect=changed):
        rejects(lambda:m.restore(output,destination),"base_backup_invalid")
    (output/m.NAMESPACE/"recovery.json").write_bytes(original)
    assert not list(destination.iterdir()) and not list(base.glob(".private-scene-recovery-*"))
    assert protected(state)==before
    manifest=json.loads((output/"manifest.json").read_text())
    manifest["artifacts"]=[e for e in manifest["artifacts"] if e["path"]!=m.NAMESPACE+"/recovery.json"]
    write(output/"manifest.json",manifest)
    rejects(lambda:m.restore(output,destination),"artifact_set_mismatch")
    assert not list(destination.iterdir())
    resign(output)
    manifest=json.loads((output/"manifest.json").read_text())
    manifest["artifacts"]=[e for e in manifest["artifacts"] if e["kind"]!="accepted-release"]
    write(output/"manifest.json",manifest)
    rejects(lambda:m.restore(output,destination),"accepted_artifact_missing")
    assert not list(destination.iterdir())
`);
});

test("stage backup holds both protocol locks, attaches checksum artifacts, and verifies the real base backup", () => {
  run(`
with tempfile.TemporaryDirectory() as directory:
    base=Path(directory);root,state,source,exported,images,assets=setup(base)
    before=protected(state);calls=[];real_run=subprocess.run
    collision=base/"collision"/(".incomplete-vrata-fixed-"+images[-1]);collision.mkdir(parents=True)
    (collision/"manifest.json").write_text("not this operation's backup")
    with patch.object(backup,"datetime") as clock,patch.object(backup,"capture",side_effect=docker):
        clock.now.return_value.strftime.return_value="fixed"
        rejects(lambda:backup.backup(root,collision.parent),"destination_exists")
    assert (collision/"manifest.json").read_text()=="not this operation's backup"
    assert protected(state)==before
    def export(command,**kwargs):
        if len(command)>2 and command[2]=="backup":
            calls.append(command)
            for lock in (".deploy.lock",".state.lock"):
                child=real_run([sys.executable,"-c",
                    "import os,fcntl,sys;fd=os.open(sys.argv[1],os.O_RDWR);fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)",
                    str(state.directory/lock)],capture_output=True)
                assert child.returncode!=0 and b"BlockingIOError" in child.stderr
            destination=Path(command[command.index("--backup-dir")+1]);shutil.copytree(exported,destination)
            assert destination.name.startswith(".incomplete-vrata-")
            assert not list(destination.parent.glob("vrata-*")),"partial export must not enter retention"
            return type("Result",(),{"returncode":0})()
        return real_run(command,**kwargs)
    with patch.object(backup,"capture",side_effect=docker),patch.object(backup.subprocess,"run",side_effect=export):
        result=backup.backup(root,base/"backups")
    assert result["validated"] and protected(state)==before
    assert len(calls)==1 and calls[0].count("--compose-file")==2
    restored=base/"restored";m.restore(result["backupDir"],restored)
    m.validate(result["backupDir"])
`);
});
