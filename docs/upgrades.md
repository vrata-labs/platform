# Upgrades And Rollback

This document describes the target upgrade policy for Vrata `0.1` self-host deployments.

## Policy

- Use explicit image tags. Keep the full commit SHA for rollback once Identity v2 or plugin format v2 is active.
- Do not use `latest` as the upgrade target.
- Back up Postgres and object storage before every minor upgrade.
- Downgrading database schema is not guaranteed.
- Rollback means returning to the previous app image tag without deleting volumes.

## Moving From Bundled MinIO To SeaweedFS

Current compose files run SeaweedFS in the `minio` service and keep objects in the new `storage-data` volume; the old `minio-data` volume is left untouched and no longer mounted. Endpoint, region and bucket names stay the same, so a backup taken before the upgrade restores into the new storage:

1. On the old release, stop writes and run `pnpm backup:compose` and `pnpm backup:validate` as below. Its `minio-bootstrap` service must still have its `mc` image locally: the upstream MinIO images can no longer be pulled.
2. Upgrade the checkout and env, then start the new stack. Bootstrap creates both buckets in the empty storage.
3. Run `pnpm restore:compose` with that backup (see `docs/backup-restore.md`), then check rooms, scene bundles, documents and room plugins.
4. Remove the `minio-data` volume only after the restored deployment is verified.

## Moving Room Documents To Private Storage

After upgrading to a release that stores room documents in `ROOM_PLUGIN_BUCKET`, run the move command from `docs/self-hosting.md` ("Room Document Storage"): first without arguments to see the counts, then with `--confirm`. A restore of a backup taken before the upgrade runs it automatically. Staging runs it after every accepted deploy.

Rolling back across the storage switch by image tag is not supported: an older checkout starts MinIO, whose images can no longer be pulled, on the old `minio-data` volume without the objects written since. Restore the pre-upgrade backup on the old release instead.

## Backup Before Upgrade

Create and validate a compose backup before changing image tags:

```bash
pnpm backup:compose -- --env-file infra/docker/.env.selfhost --compose-file infra/docker/compose.selfhost.yml --output-dir backups
pnpm backup:validate -- --backup-dir backups/vrata-<timestamp>-<image-tag>
```

The backup command exports Postgres, MinIO bucket objects, object inventory, bucket policy metadata when available, image metadata, and a checksum manifest. See `docs/backup-restore.md` for restore and disaster recovery details.

## Upgrade

Edit `infra/docker/.env.selfhost`:

```text
IMAGE_TAG=0.1.1
```

Then run:

```bash
docker compose --env-file infra/docker/.env.selfhost -f infra/docker/compose.selfhost.yml pull
docker compose --env-file infra/docker/.env.selfhost -f infra/docker/compose.selfhost.yml up -d
```

Smoke checks:

```bash
curl -fsS "$VRATA_APP_BASE_URL/health"
curl -fsS "$VRATA_APP_BASE_URL/rooms/demo-room"
curl -fsS "$VRATA_APP_BASE_URL/control-plane"
```

An upgrade never raises the room identity floor. Activating identity v2 (and the optional media boundaries) is a separate irreversible step that also restricts later rollback targets; see [Room Identity v2 Activation](self-hosting.md#room-identity-v2-activation).

## Room plugin formats: upgrade and return to the reader

1. Back up PostgreSQL and private package objects together. On the existing v1 database, deploy
   the compatible reader R (`c66bc01658411611c770557f404d2ad7e43d80b6`) first. Verify the v1
   library, bindings and content. Keep this accepted API and room-state pair available for rollback.
2. Deploy the writer W. A normal upgrade preserves the plugin floor. Before enabling writes,
   require Identity v2 and verify that **both** images of each pair (W and R) declare
   `io.vrata.room-plugin-formats=1,2`. Stop if any reader is incompatible.
   - **Self-hosted Compose:** upgrading W leaves a v1 database at floor 1. This profile has
     no supported command to activate v2 writes. Keep the floor at 1. Activation requires
     a release host that verifies both pairs and supplies proof tied to the deployment
     attempt and database. Do not edit the policy row manually.
   - **Vrata staging only:** follow the [staging activation procedure](deployment-staging.md#запись-плагинов-v2).
     Staging Deploy targets the configured staging database and cannot select a self-hosted database.
3. If floor 2 is already active (for example after a restore), use only the accepted compatible
   pair R. For self-hosted Compose, use its full 40-character SHA in [Rollback](#rollback).
   Never lower `room_plugin_schema_version` or remove descriptors. Floor 2 requires a compatible
   reader even with no active bindings. Unbound packages, unfinished uploads and tombstones
   also count when the guard inspects stored formats.
4. On R, check that old clients see v1 with the shared revision and can fetch its content.
   With `?schemaVersion=2`, the library retains v2 metadata and runtime marks enabled v2
   bindings unavailable. R must reject v2 uploads and attempts to replace or delete hidden bindings.
5. Redeploy W against the same database and object store. Compare package hashes, upload and
   cleanup states, binding IDs, generations, settings and permissions with the pre-rollback snapshot,
   accounting for any v1 edits. Verify a v2 upload retry returns the original package ID.

## Rollback

Before returning to a build without room pages, restore scene pointers supported by that build and check which rooms the old anonymous list exposes: it does not apply the newer card visibility setting. Stop the rollback if a room that must stay hidden would be listed. Do not return to `e7a62d1` with a standard-room page owner assigned; that build interprets the ownership slot as VR ownership.

For an independent reference room, the original scene URL stays in the room record. A reader without reference ZIP support serves the original scene, even if a ZIP was active at the time of rollback. Verify a fresh entry after rollback. The ZIP selection returns with a compatible reader; plugins bound to the ZIP cannot run on the original scene.

If smoke fails, leave the current env file intact for the compatibility check. Pass the
previous accepted image tag to the rollback command. Identity v2 or plugin floor 2 requires
a full 40-character commit SHA, even if no v2 bindings are enabled. The example uses reader R;
use it only if this exact API and room-state pair was accepted for your installation.

```bash
pnpm rollback:compose -- \
  --previous-image-tag c66bc01658411611c770557f404d2ad7e43d80b6 \
  --env-file infra/docker/.env.selfhost \
  --compose-file infra/docker/compose.selfhost.yml \
  --smoke-base-url "$VRATA_APP_BASE_URL" \
  --confirm-rollback
```

Do not run `down -v` during rollback unless you intentionally want to delete data.

## Migration Status

Current schema setup is bootstrap-oriented and uses idempotent table/column creation in the API storage layer. A dedicated migration runner is a planned requirement before Vrata can claim stronger production upgrade guarantees.
