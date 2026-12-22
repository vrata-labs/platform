#!/usr/bin/env python3
"""Host-side release transitions; CI owns room patching and public verification."""

import argparse
from contextlib import contextmanager
import fcntl
import ipaddress
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from staging_gate_proof import checked_sha, read_json
from staging_scene_files import activate_snapshot, prepare_snapshot, prune_snapshots


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


accepted = load("staging-accepted-release")
catalog = load("staging-template-catalog")
minio = load("staging-minio-rollout")

# Kept identical to the standalone rollback probe by the guard tests.
ROOM_PLUGIN_READER_SQL = """select greatest(
  case
    when not (to_jsonb(p) ? 'room_plugin_schema_version') then 1
    when to_jsonb(p)->'room_plugin_schema_version' = '1'::jsonb then 1
    when to_jsonb(p)->'room_plugin_schema_version' = '2'::jsonb and minimum_protocol >= 2 then 2
    else 3 end,
  (select max(case manifest->'schemaVersion'
    when '1'::jsonb then 1 when '2'::jsonb then 2 else 3 end)
   from room_plugin_packages)
) as required_reader from room_identity_protocol_policy p where singleton=true"""


class ReleaseCatalog(catalog.CatalogHost):
    """Keep the live database and target checks together before any checkout."""

    def __init__(self, host):
        super().__init__(host.root)
        self.host = host
        self.checked_images = {}

    def prepare(self, target):
        status = super().prepare(target)
        previous = self.host.state.manifest()
        # Preflight and recovery use the already accepted local pair, without
        # changing tags or requiring a registry login in read-only preflight.
        pull = previous is None or previous["imageSha"] != target
        self.checked_images[target] = self.host.require_plugin_readers(target, pull=pull)
        return status


class ReleaseHost:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.state = accepted.AcceptedState(root)
        self.catalog = ReleaseCatalog(self)
        self.env_path = self.root / "infra/docker/.env.staging"

    def env(self):
        values = {}
        for line in self.env_path.read_text().splitlines():
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                values[key] = value
        return values

    @contextmanager
    def operation_lock(self):
        # SSH cancellation may leave a remote process running. Recovery waits for
        # that operation rather than racing checkout, Compose or scene selection.
        fd = os.open(self.state.directory / ".deploy.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def run(self, args, quiet=False):
        result = subprocess.run(args, cwd=self.root, stdin=subprocess.DEVNULL, text=True, capture_output=True)
        if result.returncode:
            raise RuntimeError("staging_release_command_failed:" + args[0])
        if not quiet and result.stdout:
            print(result.stdout, file=sys.stderr, end="")
        return result.stdout.strip()

    def plugin_sql(self, query):
        return self.catalog.run(self.catalog.compose + [
            "exec", "-T", "postgres", "sh", "-c",
            'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
            "sh", query])

    def require_plugin_readers(self, image_sha, *, pull=False, fresh=False, activating=False):
        required = "1" if fresh else self.plugin_sql(ROOM_PLUGIN_READER_SQL)
        if required not in ("1", "2"):
            raise ValueError("staging_room_plugin_invalid_format")
        if activating:
            required = "2"
        values = self.env()
        images = {}
        for service, repository in (("api", "API_IMAGE_REPO"), ("room-state", "ROOM_STATE_IMAGE_REPO")):
            if not values.get(repository):
                raise ValueError("staging_room_plugin_image_missing:" + service)
            image = f"{values[repository]}:{checked_sha(image_sha)}"
            if pull:
                self.catalog.run(["docker", "pull", image])
            raw = self.catalog.run(["docker", "image", "inspect", "--format", "{{json .Config.Labels}}", image])
            labels = json.loads(raw)
            if not isinstance(labels, dict):
                raise ValueError("staging_room_plugin_invalid_labels")
            formats = labels.get("io.vrata.room-plugin-formats", "1")
            if formats != "1,2" and not (formats == "1" and required == "1"):
                raise ValueError("staging_room_plugin_incompatible:" + service)
            images[service] = image
        return images

    def preflight(self, image_sha, bootstrap=False):
        checked_sha(image_sha)
        values = self.env()
        ip = values.get("VRATA_STAGING_PUBLIC_IP") or values.get("LIVEKIT_NODE_IP")
        if not ip or values.get("LIVEKIT_NODE_IP") != ip:
            raise ValueError("staging_release_public_ip_required")
        try:
            ipaddress.IPv4Address(ip)
        except ValueError:
            raise ValueError("staging_release_public_ip_required") from None
        with self.state.locked(create=False, shared=True):
            previous = self.state.preflight(bootstrap, ip)
        if previous["release"] is not None:
            self.catalog.guard_accepted(previous["release"]["imageSha"])
            # A candidate must not leave recovery dependent on an image that the
            # live identity/room-record boundary already forbids rolling back to.
            self.catalog.prepare(previous["release"]["imageSha"])
        return {**previous, "binding": self.state.binding(image_sha)}

    def attempt_path(self, run_id, run_attempt):
        if not run_id or not run_id.isdigit() or run_attempt < 1:
            raise ValueError("staging_release_invalid_run")
        return self.state.directory / "attempts" / f"{run_id}-{run_attempt}"

    def plugin_database(self, *, require_empty=False):
        self.catalog.validate_identity_database()
        query = ("select system_identifier::text || ':' || oid::text from pg_control_system(), "
                 "pg_database where datname=current_database()")
        if require_empty:
            query += f" and not exists(select 1 {catalog.USER_RELATIONS_SQL})"
        identity = self.plugin_sql(query)
        if require_empty and not identity:
            raise ValueError("staging_room_plugin_bootstrap_not_new")
        if len(identity.split(":")) != 2 or not all(part.isdigit() for part in identity.split(":")):
            raise ValueError("staging_room_plugin_database_unknown")
        return identity

    def check_plugin_bootstrap(self):
        if accepted.regular_file_exists(self.state.directory / "previous-release.json") or self.catalog.marker():
            raise ValueError("staging_room_plugin_bootstrap_not_new")

    def create_plugin_volume(self):
        model = json.loads(self.catalog.run(self.catalog.compose + ["config", "--format", "json"]))
        config = model["volumes"]["postgres-data"]
        volume = config["name"]
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", volume) or config.get("external")
                or config.get("driver", "local") != "local" or config.get("driver_opts")):
            raise ValueError("staging_room_plugin_bootstrap_not_new")
        # Docker create succeeds for an existing volume but never updates its labels.
        # A fresh label also rules out a concurrent restore between ls and create.
        nonce = secrets.token_hex(16)
        self.run(["docker", "volume", "create", "--label", f"com.docker.compose.project={model['name']}",
                  "--label", "com.docker.compose.volume=postgres-data",
                  "--label", f"io.vrata.plugin-bootstrap={nonce}", volume], quiet=True)
        self.check_plugin_volume(volume, nonce)
        return volume, nonce

    def check_plugin_volume(self, volume, nonce, *, mounted=False):
        if mounted:
            container = self.catalog.run(self.catalog.compose + ["ps", "-q", "postgres"])
            mounts = json.loads(self.run(["docker", "inspect", "--format", "{{json .Mounts}}", container], quiet=True))
            if [m.get("Name") for m in mounts if m["Destination"] == "/var/lib/postgresql/data"] != [volume]:
                raise ValueError("staging_room_plugin_bootstrap_not_new")
        label = self.run(["docker", "volume", "inspect", "--format",
                          '{{index .Labels "io.vrata.plugin-bootstrap"}}', volume], quiet=True)
        if label != nonce:
            raise ValueError("staging_room_plugin_bootstrap_not_new")

    def plugin_activation_compose(self, image_sha, images):
        compose = ["env", f"IMAGE_TAG={image_sha}", *self.catalog.compose]
        model = json.loads(self.run(compose + ["config", "--format", "json"], quiet=True))
        expected = {**images, "remote-browser": f'{self.env()["REMOTE_BROWSER_IMAGE_REPO"]}:{image_sha}'}
        if any(model["services"][service]["image"] != image for service, image in expected.items()):
            raise ValueError("staging_release_runtime_image_mismatch")
        return compose

    def run_plugin_activation(self, attempt, database, image_sha, images, *, rollback):
        compose = self.plugin_activation_compose(image_sha, images)
        bootstrap = rollback is None
        mode = "--activate-fresh-with-identity-v2" if bootstrap else "--confirm-irreversible"
        release = ["--release", attempt.name, image_sha]
        if not bootstrap:
            release.append(checked_sha(rollback))
        # Both readers are checked against the same immutable candidate SHA.
        # Only the one-shot container receives this attempt's read-only grant.
        with tempfile.NamedTemporaryFile(mode="w", dir=attempt) as grant:
            json.dump({"attempt": attempt.name, "database": database, "candidate": image_sha,
                       "bootstrap": bootstrap, "rollback": rollback, "formats": "1,2"}, grant)
            grant.flush()
            return self.run([*compose, "run", "--rm", "-T", "--no-deps", "--pull", "never",
                             "--volume", f"{grant.name}:/run/vrata-plugin-activation.json:ro",
                             "-w", "/app", "api", "node", "apps/api/dist/plugins/activate-v2.js",
                             mode, "--database", database, *release], quiet=True)

    def install_plugin_bootstrap(self, image_sha, database, attempt, volume_proof):
        # No services are running yet. Check the exact Compose pair and Identity
        # contract before the one-shot installer commits both irreversible floors.
        catalog.assert_target_allowed(None, None, self.catalog.contract(image_sha), image_sha, 2, True, True)
        self.catalog.validate_identity_configuration()
        images = self.require_plugin_readers(image_sha, fresh=True, activating=True)
        if images != self.catalog.checked_images[image_sha]:
            raise ValueError("staging_release_runtime_image_mismatch")
        with self.state.locked(create=False, shared=True):
            previous = self.state.preflight(True, self.env()["LIVEKIT_NODE_IP"])["release"]
        if previous is not None or read_json(attempt / "previous.json") is not None:
            raise ValueError("staging_release_previous_state_changed")
        self.check_plugin_bootstrap()
        self.check_plugin_volume(*volume_proof, mounted=True)
        output = self.run_plugin_activation(attempt, database, image_sha, images, rollback=None)
        result = json.loads(output)
        if (not isinstance(result, dict) or result.get("ok") is not True or result.get("after") != 2 or result.get("raised") is not True
                or not re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", str(result.get("installation")))):
            raise ValueError("staging_room_plugin_bootstrap_unconfirmed")
        return result["installation"]

    def close_plugin_activation(self, run_id, run_attempt):
        path = self.attempt_path(run_id, run_attempt) / "plugin-activation.json"
        if accepted.regular_file_exists(path):
            accepted.atomic_write(path, "null\n")

    def rollout(self, image_sha, asset_sha, source, run_id, run_attempt, bootstrap=False, activate_plugins=False,
                activate_identity=False):
        if bootstrap and activate_plugins and not activate_identity:
            raise ValueError("staging_room_plugin_activation_requires_identity_v2")
        previous = self.preflight(image_sha, bootstrap)
        attempt = self.attempt_path(run_id, run_attempt)
        if (attempt / "plugin-activation.json").exists():
            raise ValueError("staging_room_plugin_attempt_reused")
        self.run(["git", "-c", f"safe.directory={self.root}", "fetch", "--no-tags", "--depth=1", "origin", image_sha])
        candidate_compose = self.run(["git", "-c", f"safe.directory={self.root}", "show", f"{image_sha}:infra/docker/compose.staging.yml"], quiet=True)
        if "VRATA_STAGING_SCENE_ROOT" not in candidate_compose:
            raise ValueError("staging_release_target_protocol_unsupported")
        if activate_plugins and previous["release"] is not None:
            self.require_plugin_readers(previous["release"]["imageSha"], activating=True)
        if bootstrap:
            try:
                schema = self.catalog.schema_state()["schema"]
            except RuntimeError as error:
                if str(error) != "template_rollout_postgres_not_running":
                    raise
                if activate_plugins:
                    raise ValueError("staging_room_plugin_bootstrap_not_new") from None
                self.run(self.catalog.compose + ["up", "-d", "--no-build", "--wait", "postgres"])
                schema = self.catalog.schema_state()["schema"]
            if activate_plugins:
                # With no rollback target, prove freshness before the API installs any tables.
                active = self.state.directory / "active"
                self.check_plugin_bootstrap()
                if previous["release"] is not None or active.is_symlink() or active.exists() or schema != "absent":
                    raise ValueError("staging_room_plugin_bootstrap_not_new")
                volume_proof = self.create_plugin_volume()
                self.run(self.catalog.compose + ["up", "-d", "--no-build", "--wait", "postgres"])
                if self.catalog.schema_state()["schema"] != "empty":
                    raise ValueError("staging_room_plugin_bootstrap_not_new")
                database = self.plugin_database(require_empty=True)
            if schema == "initialized":
                self.catalog.prepare(image_sha)
            elif schema in ("absent", "empty"):
                self.catalog.checked_images[image_sha] = self.require_plugin_readers(
                    image_sha, pull=True, fresh=True, activating=activate_plugins)
            else:
                raise ValueError("staging_room_plugin_preparation_missing")
        else:
            if activate_plugins:
                database = self.plugin_database()
            self.catalog.prepare(image_sha)
            self.catalog.require_room_pages_model_fixture(image_sha)
            if activate_plugins:
                self.require_plugin_readers(image_sha, activating=True)
        if activate_plugins and self.plugin_database(require_empty=bootstrap) != database:
            raise ValueError("staging_room_plugin_activation_mismatch")
        accepted.atomic_write(attempt / "previous.json", json.dumps(previous["release"]) + "\n")
        self.run(["git", "-c", f"safe.directory={self.root}", "checkout", "--detach", image_sha])
        scene_catalog = read_json(self.root / "infra/docker/staging-scene-catalog.json")
        pointer_path = attempt / "scene-urls.json"
        pointer_snapshot = read_json(pointer_path) if accepted.regular_file_exists(pointer_path) else None
        prepare_snapshot(self.state, source, image_sha, asset_sha, scene_catalog, pointer_snapshot)
        # Snapshot preparation can outlast the pulls. Check the candidate Compose
        # against the same empty database immediately before switching.
        installation = None
        if activate_plugins and bootstrap:
            if self.plugin_database(require_empty=True) != database:
                raise ValueError("staging_room_plugin_activation_mismatch")
            installation = self.install_plugin_bootstrap(image_sha, database, attempt, volume_proof)
        activate_snapshot(self.state, image_sha, asset_sha)
        self.raw_rollout(image_sha)
        if activate_plugins:
            accepted.atomic_write(attempt / "plugin-activation.json", json.dumps({
                "candidate": image_sha, "database": database, "bootstrap": bootstrap, "installation": installation
            }) + "\n")
        return {"rolledOut": image_sha}

    def raw_rollout(self, image_sha):
        images = self.catalog.checked_images.get(image_sha)
        if images is None:
            raise ValueError("staging_room_plugin_preparation_missing")
        env = {**os.environ, "VRATA_STAGING_APP_DIR": str(self.root),
               "VRATA_CHECKED_PLUGIN_IMAGES": json.dumps(images),
               "VRATA_STAGING_PUBLIC_IP": self.env()["LIVEKIT_NODE_IP"]}
        script = Path(__file__).with_name("rollout-staging-images.sh")
        if not script.is_file():
            script = self.root / "infra/docker/rollout-staging-images.sh"
        result = subprocess.run([sys.executable, str(Path(__file__).with_name("staging-minio-rollout.py")),
                                 str(script), checked_sha(image_sha)],
                                cwd=self.root, env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr, stderr=sys.stderr)
        if result.returncode:
            raise RuntimeError("staging_release_rollout_failed")

    def foundation_digests(self):
        result = {}
        for service in accepted.FOUNDATIONS:
            container = self.run(self.catalog.compose + ["ps", "-a", "-q", service], quiet=True)
            if len(container.splitlines()) != 1:
                raise ValueError("staging_release_foundation_missing")
            result[service] = self.run(["docker", "inspect", "--format", "{{.Config.Image}}", container], quiet=True)
        return result

    def publish(self, image_sha, asset_sha, proof_path, run_id, run_attempt, bootstrap=False):
        expected_snapshot = f"snapshots/{checked_sha(image_sha)}-{checked_sha(asset_sha)}"
        if (self.state.directory / "active").readlink().as_posix() != expected_snapshot:
            raise ValueError("staging_release_active_snapshot_mismatch")
        self.running_images(image_sha)
        self.catalog.verify_wave2(image_sha, proof_path)
        record = {"schemaVersion": 1, "imageSha": image_sha, "assetSha": asset_sha,
                  "snapshotId": f"{image_sha}-{asset_sha}", "foundationDigests": self.foundation_digests(),
                  "runId": run_id, "runAttempt": run_attempt}
        self.close_plugin_activation(run_id, run_attempt)
        self.state.publish(record, proof_path, bootstrap, self.env()["LIVEKIT_NODE_IP"])
        self.catalog.record_wave2(image_sha, proof_path)
        return {"published": image_sha}

    def running_images(self, image_sha):
        values = self.env()
        for service, repository in (("api", "API_IMAGE_REPO"), ("room-state", "ROOM_STATE_IMAGE_REPO"),
                                    ("remote-browser", "REMOTE_BROWSER_IMAGE_REPO")):
            container = self.run(self.catalog.compose + ["ps", "-q", service], quiet=True)
            if len(container.splitlines()) != 1:
                raise ValueError("staging_release_runtime_missing")
            image = self.run(["docker", "inspect", "--format", "{{.Config.Image}}", container], quiet=True)
            if image != f'{values.get(repository)}:{image_sha}':
                raise ValueError("staging_release_runtime_image_mismatch")

    def activate_identity_v2(self, image_sha):
        """Irreversible: raise the identity protocol floor to 2 for the rolled-out candidate.

        Both the candidate and the accepted release that an automatic rollback would restore
        must already satisfy every floor-2 capability, because the floor is never lowered."""
        checked_sha(image_sha)
        self.running_images(image_sha)
        with self.state.locked(create=False, shared=True):
            previous = self.state.manifest()
        try:
            catalog.assert_target_allowed(None, None, self.catalog.contract(image_sha), image_sha, 2, True, True)
        except ValueError as error:
            raise ValueError("staging_identity_activation_candidate_incompatible:" + str(error)) from None
        if previous is not None:
            try:
                catalog.assert_target_allowed(None, None, self.catalog.contract(previous["imageSha"]), previous["imageSha"], 2, True, True)
            except ValueError as error:
                raise ValueError("staging_identity_activation_rollback_target_incompatible:" + str(error)) from None
        try:
            self.catalog.validate_identity_database()
            self.catalog.validate_identity_configuration()
        except ValueError as error:
            raise ValueError("staging_identity_activation_configuration:" + str(error)) from None
        output = self.run(self.catalog.compose + ["exec", "-T", "-w", "/app", "api", "node",
                                                  "apps/api/dist/identity/activate-v2.js", "--confirm-irreversible"], quiet=True)
        try:
            result = json.loads(output.splitlines()[-1])
        except (IndexError, ValueError):
            raise RuntimeError("staging_identity_activation_unconfirmed") from None
        if result.get("ok") is not True or result.get("after") != 2:
            raise RuntimeError("staging_identity_activation_unconfirmed")
        if self.catalog.minimum_identity_protocol() != 2:
            raise RuntimeError("staging_identity_activation_unconfirmed")
        return {"identityProtocol": {"before": result["before"], "after": 2, "raised": result["raised"], "audit": result["audit"]},
                "rollbackTarget": previous["imageSha"] if previous else None}

    def activate_room_plugins_v2(self, image_sha, run_id, run_attempt, bootstrap=False):
        attempt = self.attempt_path(run_id, run_attempt)
        # The candidate is already running. A full rollout preflight expects the old API.
        with self.state.locked(create=False, shared=True):
            previous = self.state.preflight(bootstrap, self.env()["LIVEKIT_NODE_IP"])["release"]
        if (previous is None) != bootstrap or previous != read_json(attempt / "previous.json"):
            raise ValueError("staging_release_previous_state_changed")
        if bootstrap:
            self.check_plugin_bootstrap()
        database = self.plugin_database()
        proof = read_json(attempt / "plugin-activation.json")
        installation = proof.get("installation") if bootstrap and isinstance(proof, dict) else None
        if proof != {"candidate": image_sha, "database": database, "bootstrap": bootstrap, "installation": installation}:
            raise ValueError("staging_room_plugin_activation_mismatch")
        if bootstrap:
            if (not isinstance(installation, str) or not re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", installation)
                    or installation != self.plugin_sql("select tableoid::text || ':' || pg_relation_filenode(tableoid)::text "
                                                       "from room_identity_protocol_policy where singleton=true")):
                raise ValueError("staging_room_plugin_bootstrap_unconfirmed")
            args = ["--verify-bootstrap", "--database", database, "--installation", installation]
        if self.catalog.minimum_identity_protocol() != 2:
            raise ValueError("staging_room_plugin_activation_requires_identity_v2")
        self.running_images(image_sha)
        if previous is not None:
            self.require_plugin_readers(previous["imageSha"], activating=True)
        images = self.require_plugin_readers(image_sha, activating=True)
        for service, image in images.items():
            container = self.catalog.run(self.catalog.compose + ["ps", "-q", service])
            running = self.catalog.run(["docker", "inspect", "--format", "{{.Image}}", container])
            if not running or running != self.catalog.run(["docker", "image", "inspect", "--format", "{{.Id}}", image]):
                raise ValueError("staging_release_runtime_image_mismatch")
        if bootstrap:
            output = self.run(self.catalog.compose + ["exec", "-T", "-w", "/app", "api", "node",
                                                      "apps/api/dist/plugins/activate-v2.js", *args], quiet=True)
        else:
            output = self.run_plugin_activation(attempt, database, image_sha, images,
                                                rollback=checked_sha(previous["imageSha"]))
        result = json.loads(output)
        if (not isinstance(result, dict) or result.get("ok") is not True or result.get("after") != 2
                or result.get("dryRun") is not bootstrap or type(result.get("raised")) is not bool
                or (bootstrap and result["raised"])
                or result.get("before") != (1 if result["raised"] else 2)
                or self.plugin_sql("select room_plugin_schema_version from room_identity_protocol_policy where singleton=true") != "2"):
            raise RuntimeError("staging_room_plugin_activation_unconfirmed")
        return {"roomPluginSchemaVersion": 2, "raised": result["raised"],
                "rollbackTarget": previous["imageSha"] if previous else None}

    def activate_media_codec3(self, image_sha):
        """Irreversible: raise the media codec boundary to 3 for the rolled-out candidate.

        Codec-2 grants stop and codec-2 rooms are retired. Both the candidate and the accepted release
        an automatic rollback would restore must enforce the raised boundary, which is never lowered."""
        checked_sha(image_sha)
        self.running_images(image_sha)
        if self.catalog.minimum_identity_protocol() != 2:
            raise ValueError("staging_media_activation_requires_identity_v2")
        with self.state.locked(create=False, shared=True):
            previous = self.state.manifest()
        try:
            catalog.assert_target_allowed(None, None, self.catalog.contract(image_sha), image_sha, 2, True, True, media_codec=3)
        except ValueError as error:
            raise ValueError("staging_media_activation_candidate_incompatible:" + str(error)) from None
        if previous is not None:
            try:
                catalog.assert_target_allowed(None, None, self.catalog.contract(previous["imageSha"]), previous["imageSha"], 2, True, True,
                                              media_codec=3)
            except ValueError as error:
                raise ValueError("staging_media_activation_rollback_target_incompatible:" + str(error)) from None
        try:
            self.catalog.validate_identity_database()
            self.catalog.validate_identity_configuration()
        except ValueError as error:
            raise ValueError("staging_media_activation_configuration:" + str(error)) from None
        output = self.run(self.catalog.compose + ["exec", "-T", "-w", "/app", "api", "node",
                                                  "apps/api/dist/identity/activate-media-codec.js", "--confirm-irreversible"], quiet=True)
        try:
            result = json.loads(output.splitlines()[-1])
        except (IndexError, ValueError):
            raise RuntimeError("staging_media_activation_unconfirmed") from None
        if result.get("ok") is not True or result.get("after") != 3:
            raise RuntimeError("staging_media_activation_unconfirmed")
        if self.catalog.media_codec() != 3:
            raise RuntimeError("staging_media_activation_unconfirmed")
        return {"mediaCodec": {"before": result["before"], "after": 3, "raised": result["raised"]},
                "rollbackTarget": previous["imageSha"] if previous else None}

    def rotate_media_namespace(self, image_sha):
        """Irreversible: replace the stand's media namespace and retire the previous one.

        Grants are issued in a fresh namespace and the reconciler deletes every native room of the retired one. Both
        the candidate and the accepted release an automatic rollback would restore must issue in the rotated namespace."""
        checked_sha(image_sha)
        self.running_images(image_sha)
        if self.catalog.minimum_identity_protocol() != 2:
            raise ValueError("staging_media_rotation_requires_identity_v2")
        media_codec = self.catalog.media_codec()
        with self.state.locked(create=False, shared=True):
            previous = self.state.manifest()
        try:
            catalog.assert_target_allowed(None, None, self.catalog.contract(image_sha), image_sha, 2, True, True,
                                          media_codec=media_codec, namespace_rotated=True)
        except ValueError as error:
            raise ValueError("staging_media_rotation_candidate_incompatible:" + str(error)) from None
        if previous is not None:
            try:
                catalog.assert_target_allowed(None, None, self.catalog.contract(previous["imageSha"]), previous["imageSha"], 2, True, True,
                                              media_codec=media_codec, namespace_rotated=True)
            except ValueError as error:
                raise ValueError("staging_media_rotation_rollback_target_incompatible:" + str(error)) from None
        try:
            self.catalog.validate_identity_database()
            self.catalog.validate_identity_configuration()
        except ValueError as error:
            raise ValueError("staging_media_rotation_configuration:" + str(error)) from None
        output = self.run(self.catalog.compose + ["exec", "-T", "-w", "/app", "api", "node", "apps/api/dist/identity/rotate-media-namespace.js",
                                                  "--previous=retire", "--confirm-irreversible"], quiet=True)
        try:
            result = json.loads(output.splitlines()[-1])
        except (IndexError, ValueError):
            raise RuntimeError("staging_media_rotation_unconfirmed") from None
        if (result.get("ok") is not True or result.get("rotated") is not True or result.get("previous") != "retire"
                or type(result.get("retired")) is not int or result["retired"] < 1 or result.get("before") == result.get("after")):
            raise RuntimeError("staging_media_rotation_unconfirmed")
        if self.catalog.media_namespace_rotated() is not True:
            raise RuntimeError("staging_media_rotation_unconfirmed")
        return {"mediaNamespace": {"before": result["before"], "after": result["after"], "retired": result["retired"]},
                "rollbackTarget": previous["imageSha"] if previous else None}

    def rollback(self, image_sha, run_id, run_attempt):
        self.close_plugin_activation(run_id, run_attempt)
        result = self.state.committed(image_sha, run_id, run_attempt)
        if result["published"]:
            raise RuntimeError("staging_release_committed_metadata_repair_required")
        previous_path = self.attempt_path(run_id, run_attempt) / "previous.json"
        if not accepted.regular_file_exists(previous_path):
            return {"rollback": "not_started"}
        previous = read_json(previous_path)
        if previous is None:
            return {"rollback": "no_previous_release", "bootstrap": True}
        previous = accepted.validate_release(previous)
        current = self.state.manifest()
        if current != previous:
            raise ValueError("staging_release_previous_state_changed")
        target = previous["imageSha"]
        self.catalog.prepare(target)
        self.run(["git", "-c", f"safe.directory={self.root}", "checkout", "--detach", target])
        activate_snapshot(self.state, target, previous["assetSha"])
        self.raw_rollout(target)
        return {"rollback": "restored", "imageSha": target, "assetSha": previous["assetSha"]}

    def prune(self, image_sha):
        release = self.preflight(image_sha)["release"]
        if release["imageSha"] != image_sha:
            raise ValueError("staging_release_cleanup_image_mismatch")
        return prune_snapshots(self.state)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["preflight", "rollout", "publish", "rollback", "prune", "committed", "activate-identity-v2",
                                            "activate-media-codec3", "activate-room-plugins-v2", "rotate-media-namespace"])
    parser.add_argument("--root", required=True)
    parser.add_argument("--image-sha", required=True)
    parser.add_argument("--asset-sha")
    parser.add_argument("--source")
    parser.add_argument("--gate-proof")
    parser.add_argument("--run-id")
    parser.add_argument("--run-attempt", type=int, default=1)
    parser.add_argument("--bootstrap", action="store_true")
    parser.add_argument("--activate-room-plugins-v2", action="store_true")
    parser.add_argument("--activate-identity-v2", action="store_true")
    args = parser.parse_args()
    host = ReleaseHost(args.root)
    checked_sha(args.image_sha)
    if args.command == "preflight":
        result = host.preflight(args.image_sha, args.bootstrap)
    elif args.command != "committed":
        with host.operation_lock():
            if args.command == "activate-identity-v2":
                result = host.activate_identity_v2(args.image_sha)
            elif args.command == "activate-media-codec3":
                result = host.activate_media_codec3(args.image_sha)
            elif args.command == "activate-room-plugins-v2":
                result = host.activate_room_plugins_v2(args.image_sha, args.run_id, args.run_attempt, args.bootstrap)
            elif args.command == "rotate-media-namespace":
                result = host.rotate_media_namespace(args.image_sha)
            elif args.command == "rollout":
                result = host.rollout(args.image_sha, checked_sha(args.asset_sha), args.source, args.run_id, args.run_attempt,
                                      args.bootstrap, args.activate_room_plugins_v2, args.activate_identity_v2)
            elif args.command == "publish":
                result = host.publish(args.image_sha, checked_sha(args.asset_sha), args.gate_proof, args.run_id, args.run_attempt, args.bootstrap)
            elif args.command == "prune":
                result = host.prune(args.image_sha)
            else:
                result = host.rollback(args.image_sha, args.run_id, args.run_attempt)
    else:
        result = host.state.committed(args.image_sha, args.run_id, args.run_attempt)
    print(json.dumps(result, sort_keys=True))


def run_cli():
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        message = str(error)
        if not message.startswith(("staging_", "accepted_", "template_")) and message not in catalog.ROOM_PAGES_REFUSALS:
            message = "staging_release_operation_failed"
        raise SystemExit(message) from None


if __name__ == "__main__":
    run_cli()
