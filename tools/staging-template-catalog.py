#!/usr/bin/env python3
"""Guard catalog changes and image downgrades outside the target git checkout.

The successful deploy gate records the first compatible Wave 2 image once. Neither
catalog activation nor subsequent successful deployments may replace that marker.
No room or volume is deleted by this tool.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import shlex
from urllib.parse import unquote, urlparse
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from staging_gate_proof import load_gate_proof

_state_spec = importlib.util.spec_from_file_location("staging_release_state", Path(__file__).with_name("staging-accepted-release.py"))
_state_module = importlib.util.module_from_spec(_state_spec)
_state_spec.loader.exec_module(_state_module)
AcceptedState = _state_module.AcceptedState


# Match the API reader's version resolution and reference markers; return no room data.
ROOM_RECORD_SCHEMA_SQL = (
    "select count(*) = 9 from pg_attribute where not attisdropped and attnum > 0 and ("
    "(attrelid = to_regclass('rooms') and attname in ('template_id', 'template_version', 'room_type', 'owner_participant_id'))"
    " or (attrelid = to_regclass('templates') and attname in ('template_id', 'current_version'))"
    " or (attrelid = to_regclass('template_versions') and (attname in ('template_id', 'version') or (attname = 'snapshot' and atttypid = 'jsonb'::regtype))))")
OWNERLESS_REFERENCE_PERSONAL_SQL = (
    "select exists(select 1 from rooms r"
    " left join templates t on t.template_id = r.template_id"
    " left join template_versions tv on tv.template_id = r.template_id and tv.version = coalesce(r.template_version, t.current_version)"
    " cross join lateral (select case when jsonb_typeof(tv.snapshot) = 'string' then (tv.snapshot #>> '{}')::jsonb else tv.snapshot end as snapshot) s"
    " where r.room_type = 'personal' and r.owner_participant_id is null"
    " and (s.snapshot is null or jsonb_typeof(s.snapshot) <> 'object' or s.snapshot ?| array['defaults', 'scene', 'assetLock']))")


# Room pages refusals of a deploy or rollback; the release CLI reports these codes to the operator verbatim.
ROOM_PAGES_OWNER_POLICY_REFUSAL = "room_pages_rollback_requires_compatible_owner_policy"
ROOM_PAGES_CARD_POLICY_REFUSAL = "room_pages_rollback_requires_compatible_card_policy"
ROOM_PAGES_MODEL_FIXTURE_REFUSAL = "room_pages_staging_requires_model_fixture_before_catalog_activation"
ROOM_PAGES_REFUSALS = frozenset({ROOM_PAGES_OWNER_POLICY_REFUSAL, ROOM_PAGES_CARD_POLICY_REFUSAL, ROOM_PAGES_MODEL_FIXTURE_REFUSAL})


# Active means a reference template is current; read from PostgreSQL so a candidate API cannot misreport it.
CATALOG_STATE_SQL = ("select case when exists (select 1 from templates where status = 'active' and current_version <> '0.1.0')"
                     " then 'active' else 'wave2' end")


def sha(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{40}", value):
        raise ValueError("template_rollout_invalid_sha")
    return value


def supports_references(contract):
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and contract.get("templateSchema") == 2
            and contract.get("referenceTemplateVersions") == ["1.0.0", "2.0.0"])


def supports_identity_boundary(contract):
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and type(contract.get("identityProtocolFloorGuard")) is int
            and contract["identityProtocolFloorGuard"] == 1)


def supports_room_record_reader(contract):
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and type(contract.get("roomRecordReader")) is int
            and contract["roomRecordReader"] >= 2)


def supports_frame_token_codec(contract):
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and type(contract.get("frameTokenCodec")) is int
            and contract["frameTokenCodec"] == 2)


def supports_media_codec_boundary(contract, media_codec):
    # The image reads the persistent media boundary: it issues the raised codec and retires older rooms.
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and type(contract.get("mediaCodecBoundary")) is int
            and contract["mediaCodecBoundary"] >= media_codec)


def supports_media_namespace_rotation(contract):
    # The image issues grants in the rotated namespace and deletes the native rooms of retired ones.
    return (isinstance(contract, dict) and contract.get("schemaVersion") == 1
            and type(contract.get("mediaNamespaceRotation")) is int
            and contract["mediaNamespaceRotation"] >= 1)


def assert_target_allowed(marker, status, target_contract, target_sha, minimum_identity_protocol=1, identity_bound=False,
                          ownerless_reference_personal=False, media_codec=2, namespace_rotated=False):
    sha(target_sha)
    if type(minimum_identity_protocol) is not int or minimum_identity_protocol < 1:
        raise ValueError("identity_rollout_invalid_protocol_floor")
    if type(media_codec) is not int or media_codec not in (2, 3) or (media_codec > 2 and minimum_identity_protocol < 2):
        raise ValueError("media_rollout_invalid_codec_boundary")
    if type(identity_bound) is not bool:
        raise ValueError("identity_rollout_invalid_binding_state")
    if type(namespace_rotated) is not bool or (namespace_rotated and minimum_identity_protocol < 2):
        raise ValueError("media_rollout_invalid_namespace_rotation")
    if type(ownerless_reference_personal) is not bool:
        raise ValueError("room_record_rollout_invalid_reference_state")
    if minimum_identity_protocol >= 2 or identity_bound:
        if not supports_identity_boundary(target_contract):
            raise ValueError("identity_rollback_below_boundary_forbidden")
    # Floor two permits concurrent ownerless creation after the data probe.
    if minimum_identity_protocol >= 2 or ownerless_reference_personal:
        if not supports_room_record_reader(target_contract):
            raise ValueError("room_record_rollback_requires_reader2")
    # The target commit's API and remote-browser Dockerfiles label this codec (contract test).
    if minimum_identity_protocol >= 2 or identity_bound:
        if not supports_frame_token_codec(target_contract):
            raise ValueError("frame_rollback_requires_codec2")
    if minimum_identity_protocol >= 2:
        if (not isinstance(target_contract, dict)
                or type(target_contract.get("mediaIdentityCodec")) is not int
                or target_contract["mediaIdentityCodec"] != 2):
            raise ValueError("media_rollback_requires_identity_codec2")
        if (type(target_contract.get("mediaScreenReconciler")) is not int
                or target_contract["mediaScreenReconciler"] != 2):
            raise ValueError("media_rollback_requires_screen_reconciler2")
    # The media boundary is never lowered: an image that would issue codec-2 grants again is refused.
    if media_codec > 2 and not supports_media_codec_boundary(target_contract, media_codec):
        raise ValueError("media_rollback_below_codec_boundary_forbidden")
    # After a rotation an older image would issue grants in the activation namespace and never retire anything.
    if namespace_rotated and not supports_media_namespace_rotation(target_contract):
        raise ValueError("media_rollback_without_namespace_rotation_forbidden")
    if marker:
        sha(marker)
        if not supports_references(target_contract):
            raise ValueError("template_rollback_below_wave2_forbidden")
    if status and not supports_references(target_contract):
        if status["state"] != "wave2" or status["referenceRoomCount"] != 0:
            raise ValueError("template_rollback_requires_reference_capable_image")


USER_RELATIONS_SQL = """from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
    where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_(toast|temp)'
    and c.relkind in ('r','p','v','m','S','f')"""


class CatalogHost:
    def __init__(self, root, state_dir=None):
        self.root = Path(root).resolve()
        self.marker_path = self.root / "infra/docker/.template-wave2-rollback-sha"
        self.success_path = self.root / "infra/docker/.staging-successful-image-tag"
        self.state_dir = state_dir
        self.compose = ["docker", "compose", "--env-file", str(self.root / "infra/docker/.env.staging"),
                        "-f", str(self.root / "infra/docker/compose.staging.yml")]

    def read_only_compose_environment(self):
        environment = os.environ.copy()
        env_file = self.root / "infra/docker/.env.staging"
        lines = env_file.read_text().splitlines()
        for key in ("VRATA_INTERNAL_SERVICE_TOKEN", "VRATA_IDENTITY_PROXY_TOKEN"):
            if environment.get(key):
                continue
            environment.pop(key, None)
            configured = any(re.match(r"^\s*(?:export\s+)?" + key + r"\s*=\s*\S+", line)
                             and not re.search(r"=\s*['\"]?REPLACE_WITH_", line) for line in lines)
            if not configured:
                # Only render/read an already-running database after a failed
                # checkout. Never write this value or start a service with it.
                environment[key] = "unconfigured-read-only-preflight"
        return environment

    def run(self, args, optional=False):
        read_only_compose = args[:len(self.compose)] == self.compose and args[len(self.compose):len(self.compose) + 1] in (["config"], ["exec"], ["ps"])
        environment = self.read_only_compose_environment() if read_only_compose else None
        result = subprocess.run(args, cwd=self.root, env=environment, stdin=subprocess.DEVNULL,
                                text=True, capture_output=True, timeout=600)
        if result.returncode:
            if optional:
                return None
            # Docker stderr can contain configuration values; do not echo it.
            raise RuntimeError("template_rollout_command_failed:" + args[0])
        return result.stdout.strip()

    def marker(self):
        try:
            metadata = self.marker_path.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError("template_rollout_invalid_marker_file")
        return sha(self.marker_path.read_text().strip())

    def contract(self, target):
        result = self.run(["git", "-c", f"safe.directory={self.root}", "show",
                           f"{sha(target)}:infra/docker/template-rollout.json"], optional=True)
        return json.loads(result) if result else None

    def container(self):
        container = self.run(self.compose + ["ps", "-q", "api"])
        if not container or "\n" in container:
            raise RuntimeError("template_rollout_running_api_required")
        return container

    def image_sha(self, container):
        image = self.run(["docker", "inspect", "--format", "{{.Config.Image}}", container])
        return sha(image.rsplit(":", 1)[-1])

    def cli(self, args, required=True):
        container = self.container()
        present = self.run(["docker", "exec", container, "test", "-f", "apps/api/dist/template-catalog-cli.js"], optional=True)
        if present is None:
            if required or self.marker():
                raise RuntimeError("template_rollout_cli_required")
            return None
        env = ["-e", f"VRATA_TEMPLATE_WAVE2_SHA={self.marker() or ''}"]
        result = self.run(["docker", "exec", *env, container, "node", "apps/api/dist/template-catalog-cli.js", *args])
        payload = json.loads(result)
        if args[0] != "preflight" and payload.get("imageSha") != self.image_sha(container):
            raise RuntimeError("template_rollout_running_image_mismatch")
        return payload

    def verify_status(self, expected, status):
        if status["imageSha"] != sha(expected):
            raise ValueError("template_rollout_image_mismatch")
        if not supports_references(self.contract(expected)):
            raise ValueError("template_rollout_contract_missing")
        if not self.marker() and status["state"] != "wave2":
            raise ValueError("template_rollout_wave2_gate_required")
        return {"wave2Marker": self.marker(), "state": status["state"]}

    def verify_wave2(self, expected, gate_proof):
        if gate_proof is None:
            raise ValueError("template_rollout_successful_gate_required")
        load_gate_proof(gate_proof, self.root, sha(expected))
        return self.verify_status(expected, self.cli(["status"]))

    def record_wave2(self, expected, gate_proof=None):
        expected = sha(expected)
        proof = load_gate_proof(gate_proof, self.root, expected) if gate_proof else None
        state = AcceptedState(self.root, self.state_dir)
        with state.locked(create=False):
            try:
                release = state.preflight()["release"]
            except ValueError as error:
                if str(error) == "accepted_release_missing":
                    raise ValueError("template_rollout_successful_gate_required") from None
                raise
            if release["imageSha"] != expected:
                raise ValueError("template_rollout_accepted_image_mismatch")
            if proof and (proof["runId"], proof["runAttempt"]) != (release["runId"], release["runAttempt"]):
                raise ValueError("template_rollout_accepted_run_mismatch")
            status = self.cli(["status"])
            self.verify_status(expected, status)
            if not self.marker():
                self.create_marker(expected)
        return {"wave2Marker": self.marker(), "state": status["state"]}

    def create_marker(self, expected):
        fd, temporary = tempfile.mkstemp(prefix=".wave2-marker-", dir=self.marker_path.parent)
        try:
            with os.fdopen(fd, "w") as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(sha(expected) + "\n")
                output.flush()
                os.fsync(output.fileno())
            try:
                os.link(temporary, self.marker_path)
            except FileExistsError:
                self.marker()
            directory = os.open(self.marker_path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            os.unlink(temporary)

    def guard_accepted(self, expected):
        state = AcceptedState(self.root, self.state_dir)
        with state.locked(create=False):
            release = state.preflight()["release"]
            if release["imageSha"] != sha(expected):
                raise ValueError("template_rollout_accepted_image_mismatch")
            status = self.verify_status(expected, self.cli(["status"]))
            if status["wave2Marker"] is None:
                raise ValueError("template_rollout_finalization_pending")
            return status

    def schema_state(self):
        configuration = json.loads(self.run(self.compose + ["config", "--format", "json"]))
        volume = configuration.get("volumes", {}).get("postgres-data", {}).get("name")
        if not isinstance(volume, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", volume):
            raise ValueError("template_rollout_postgres_volume_unknown")
        volumes = self.run(["docker", "volume", "ls", "--format", "{{.Name}}"])
        containers = self.run(self.compose + ["ps", "-a", "-q", "postgres"])
        if volume not in volumes.splitlines():
            if containers:
                raise ValueError("template_rollout_postgres_volume_missing")
            return {"schema": "absent"}
        running = self.run(self.compose + ["ps", "-q", "postgres"])
        if not running or len(running.splitlines()) != 1:
            raise RuntimeError("template_rollout_postgres_not_running")
        result = self.run(self.compose + ["exec", "-T", "postgres", "sh", "-c",
                         'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh",
                         f"select json_build_object('relations', (select count(*) {USER_RELATIONS_SQL}), "
                         "'templates', exists(select 1 from pg_catalog.pg_class where oid=to_regclass('public.templates') and relkind in ('r','p')), "
                         "'rooms', exists(select 1 from pg_catalog.pg_class where oid=to_regclass('public.rooms') and relkind in ('r','p')))"])
        try:
            status = json.loads(result)
        except json.JSONDecodeError:
            raise ValueError("template_rollout_schema_invalid") from None
        if (not isinstance(status, dict) or set(status) != {"relations", "templates", "rooms"}
                or type(status["relations"]) is not int or status["relations"] < 0
                or type(status["templates"]) is not bool or type(status["rooms"]) is not bool):
            raise ValueError("template_rollout_schema_invalid")
        if status == {"relations": 0, "templates": False, "rooms": False}:
            return {"schema": "empty"}
        # Core presence enables prepare; API initialization still validates the full schema.
        if status["relations"] >= 2 and status["templates"] and status["rooms"]:
            return {"schema": "initialized"}
        raise ValueError("template_rollout_schema_partial")

    def prepare(self, target):
        marker = self.marker()
        contract = self.contract(target)
        self.validate_identity_database()
        # This path must work even when a failed rollout has stopped the API.
        # Query PostgreSQL directly; only CLI mutations need a healthy API image.
        result = self.run(self.compose + ["exec", "-T", "postgres", "sh", "-c",
                         'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh",
                         f"select json_build_object('state', ({CATALOG_STATE_SQL}), 'referenceRoomCount', (select count(*) from rooms where template_version <> '0.1.0'))"])
        status = json.loads(result)
        minimum_identity_protocol = self.minimum_identity_protocol()
        if minimum_identity_protocol >= 2 and self.read_only_compose_environment().get("VRATA_INTERNAL_SERVICE_TOKEN") == "unconfigured-read-only-preflight":
            raise ValueError("identity_rollout_internal_service_token_required")
        identity_bound = self.identity_bound()
        ownerless = self.ownerless_reference_personal()
        media_codec = self.media_codec()
        namespace_rotated = self.media_namespace_rotated()
        assert_target_allowed(marker, status, contract, target, minimum_identity_protocol, identity_bound,
                              ownerless_reference_personal=ownerless, media_codec=media_codec, namespace_rotated=namespace_rotated)
        if (contract or {}).get("roomPagesPolicy") != 1:
            self.assert_legacy_room_pages_compatible(identity_bound)
        if supports_identity_boundary(contract):
            self.validate_identity_configuration()
        # Preparation never silently changes availability. A deliberate return to
        # Wave 2 uses rollback first; compatible routine deploys preserve catalog.
        return {"targetSha": target, "wave2Marker": marker, "state": status["state"],
                "minimumIdentityProtocol": minimum_identity_protocol, "identityAuthorityBound": identity_bound,
                "ownerlessReferencePersonal": ownerless, "mediaCodec": media_codec, "mediaNamespaceRotated": namespace_rotated}

    def assert_legacy_room_pages_compatible(self, identity_bound):
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        if identity_bound:
            owners = self.run(command + ["select exists(select 1 from room_identity_authority_v2 a join rooms r "
                                         "using (tenant_id, room_id) where r.room_type='standard' and a.owner_identity_id is not null)"])
            if owners != "f":
                raise ValueError(ROOM_PAGES_OWNER_POLICY_REFUSAL)
        settings = self.run(command + ["select to_regclass('room_page_settings') is not null"])
        if settings == "f":
            return
        if settings != "t" or self.run(command + [
            "select exists(select 1 from room_page_settings p join rooms r using (room_id) "
            "where p.visibility='authenticated' and r.status is distinct from 'disabled' and r.disabled_at is null "
            "and coalesce(r.visibility,'public') not in ('private','unlisted') "
            "and not exists(select 1 from integration_tenants t where t.tenant_id=r.tenant_id))"
        ]) != "f":
            raise ValueError(ROOM_PAGES_CARD_POLICY_REFUSAL)

    def require_room_pages_model_fixture(self, target):
        if (self.contract(target) or {}).get("roomPagesPolicy") != 1 or self.catalog_state()["state"] != "active":
            return
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        if self.run(command + [
            "select count(*)=2 from rooms where room_id in ('qa-legacy-room-pages-model-0','qa-legacy-room-pages-model-1') "
            "and tenant_id='demo-tenant' and template_id='personal-workspace-basic' and template_version='0.1.0' "
            "and room_type='personal' and owner_participant_id='qa-room-pages-model-owner'"
        ]) != "t":
            raise ValueError(ROOM_PAGES_MODEL_FIXTURE_REFUSAL)

    def catalog_state(self):
        """Catalog of the accepted database before a rollout. A host without a database yet starts on Wave 2;
        the staging gate may skip reference-catalog checks only then."""
        schema = self.schema_state()["schema"]
        if schema != "initialized":
            return {"state": "wave2", "schema": schema}
        value = self.run(self.compose + ["exec", "-T", "postgres", "sh", "-c",
                         'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh", CATALOG_STATE_SQL])
        if value not in ("active", "wave2"):
            raise ValueError("template_rollout_catalog_state_invalid")
        return {"state": value, "schema": schema}

    def identity_bound(self):
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        exists = self.run(command + ["select to_regclass('room_identity_authority_v2') is not null"])
        if exists == "f":
            return False
        if exists != "t":
            raise ValueError("identity_rollout_invalid_binding_state")
        value = self.run(command + ["select exists(select 1 from room_identity_authority_v2)"])
        if value not in ("t", "f"):
            raise ValueError("identity_rollout_invalid_binding_state")
        return value == "t"

    def ownerless_reference_personal(self):
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        rooms = self.run(command + ["select to_regclass('rooms') is not null"])
        if rooms == "f":
            boundary = self.run(command + ["select to_regclass('room_identity_protocol_policy') is not null"
                                           " or to_regclass('room_identity_authority_v2') is not null"])
            if boundary == "f":
                return False
            raise ValueError("room_record_rollout_invalid_reference_state")
        if rooms != "t" or self.run(command + [ROOM_RECORD_SCHEMA_SQL]) != "t":
            raise ValueError("room_record_rollout_invalid_reference_state")
        value = self.run(command + [OWNERLESS_REFERENCE_PERSONAL_SQL])
        if value not in ("t", "f"):
            raise ValueError("room_record_rollout_invalid_reference_state")
        return value == "t"

    def validate_identity_configuration(self):
        model = json.loads(self.run(self.compose + ["config", "--format", "json"]))
        secrets = [model.get("services", {}).get(service, {}).get("environment", {}).get("STATE_TOKEN_SECRET")
                   for service in ("api", "room-state")]
        if any(not isinstance(value, str) or not value.strip() or value.strip() == "dev-state-secret" or value.strip().startswith("REPLACE_WITH_") for value in secrets):
            raise ValueError("identity_rollout_state_secret_required")
        if secrets[0] != secrets[1]:
            raise ValueError("identity_rollout_state_secret_mismatch")
        # The v2 credential codecs refuse a shorter signing key; activating with one would fail every admission.
        if len(secrets[0].strip().encode()) < 32:
            raise ValueError("identity_rollout_state_secret_too_short")
        # Inspect only the configured host credential: an older accepted Compose
        # may not yet pass it to every service introduced by the target release.
        matches = [re.match(r"^\s*(?:export\s+)?VRATA_INTERNAL_SERVICE_TOKEN\s*=(.*)$", line)
                   for line in (self.root / "infra/docker/.env.staging").read_text().splitlines()]
        matches = [match for match in matches if match]
        try:
            values = shlex.split(matches[0].group(1), comments=True) if len(matches) == 1 else []
        except ValueError:
            values = []
        token = values[0] if len(values) == 1 else ""
        if (len(token) < 32 or any(character.isspace() for character in token) or token.startswith("REPLACE_WITH_")
                or token in ("dev-internal-service-token", "unconfigured-read-only-preflight")):
            raise ValueError("identity_rollout_internal_service_token_required")

    def validate_identity_database(self):
        model = json.loads(self.run(self.compose + ["config", "--format", "json"]))
        api = model.get("services", {}).get("api", {}).get("environment", {})
        postgres = model.get("services", {}).get("postgres", {}).get("environment", {})
        try:
            url = urlparse(api.get("POSTGRES_URL", ""))
            valid = (url.scheme in ("postgres", "postgresql") and url.hostname == "postgres"
                     and url.port in (None, 5432) and not url.query and not api.get("PGOPTIONS")
                     and unquote(url.username or "") == postgres.get("POSTGRES_USER")
                     and unquote(url.path.removeprefix("/")) == postgres.get("POSTGRES_DB")
                     and not any(postgres.get(key) for key in ("PGHOST", "PGHOSTADDR", "PGPORT", "PGOPTIONS", "PGSERVICE", "PGSERVICEFILE")))
        except (TypeError, ValueError):
            valid = False
        if not valid:
            raise ValueError("identity_rollout_requires_matching_bundled_database")

    def minimum_identity_protocol(self):
        # The API may be stopped or be the incompatible image being rolled back.
        # Missing rows/errors are not a license to return to legacy authentication.
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        exists = self.run(command + ["select to_regclass('room_identity_protocol_policy') is not null"])
        if exists == "f":
            return 1  # A database that predates the boundary schema.
        if exists != "t":
            raise ValueError("identity_rollout_invalid_protocol_floor")
        value = self.run(command + ["select minimum_protocol from room_identity_protocol_policy where singleton=true"])
        if not re.fullmatch(r"[1-9][0-9]*", value):
            raise ValueError("identity_rollout_invalid_protocol_floor")
        return int(value)

    def media_codec(self):
        # A database before the media lineage migration has the implicit codec 2. An unreadable
        # or unexpected value never licenses a rollback to an image that issues codec-2 grants.
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        exists = self.run(command + ["select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy')"
                                     " and attname='media_codec' and not attisdropped)"])
        if exists == "f":
            return 2
        if exists != "t":
            raise ValueError("media_rollout_invalid_codec_boundary")
        value = self.run(command + ["select media_codec from room_identity_protocol_policy where singleton=true"])
        if value not in ("2", "3"):
            raise ValueError("media_rollout_invalid_codec_boundary")
        return int(value)

    def media_namespace_rotated(self):
        # A database before the rotation migration was never rotated. An unreadable value never licenses a rollback.
        command = self.compose + ["exec", "-T", "postgres", "sh", "-c",
                                  'psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"', "sh"]
        exists = self.run(command + ["select exists(select 1 from pg_attribute where attrelid=to_regclass('room_identity_protocol_policy')"
                                     " and attname='rotated_media_namespace' and not attisdropped)"])
        if exists == "f":
            return False
        if exists != "t":
            raise ValueError("media_rollout_invalid_namespace_rotation")
        value = self.run(command + ["select rotated_media_namespace is not null from room_identity_protocol_policy where singleton=true"])
        if value not in ("t", "f"):
            raise ValueError("media_rollout_invalid_namespace_rotation")
        return value == "t"

    def mutate(self, command, expected):
        marker = self.marker()
        if not marker or not supports_references(self.contract(marker)):
            raise ValueError("template_rollout_verified_wave2_required")
        state = AcceptedState(self.root, self.state_dir)
        with state.locked(create=False):
            release = state.preflight()["release"]
            if release["imageSha"] != sha(expected):
                raise ValueError("template_rollout_accepted_image_mismatch")
            status = self.cli(["status"])
            if status["imageSha"] != sha(expected):
                raise ValueError("template_rollout_image_mismatch")
            args = [command, "--expected-image-sha", expected]
            if command == "activate":
                args += ["--rollback-sha", marker]
            result = self.cli(args)
        if result["state"] != ("active" if command == "activate" else "wave2"):
            raise RuntimeError("template_rollout_catalog_state_mismatch")
        return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["status", "preflight", "schema-state", "catalog-state", "verify-wave2", "record-wave2", "guard-accepted", "prepare", "activate", "rollback"])
    parser.add_argument("--root", required=True)
    parser.add_argument("--sha")
    parser.add_argument("--gate-proof")
    parser.add_argument("--state-dir")
    args = parser.parse_args()
    host = CatalogHost(args.root, args.state_dir)
    if args.command in ("status", "preflight"):
        result = host.cli([args.command])
        if args.command == "status":
            result["wave2Marker"] = host.marker()
    elif args.command == "record-wave2":
        result = host.record_wave2(sha(args.sha), args.gate_proof)
    elif args.command == "verify-wave2":
        result = host.verify_wave2(sha(args.sha), args.gate_proof)
    elif args.command == "guard-accepted":
        result = host.guard_accepted(sha(args.sha))
    elif args.command == "schema-state":
        result = host.schema_state()
    elif args.command == "catalog-state":
        result = host.catalog_state()
    elif args.command == "prepare":
        result = host.prepare(sha(args.sha))
    else:
        result = host.mutate(args.command, sha(args.sha))
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        raise SystemExit(str(error)) from None
