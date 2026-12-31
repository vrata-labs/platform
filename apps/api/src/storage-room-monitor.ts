import type { PoolClient } from "pg";
import { roomSceneHashFromManifestPath, type RoomMonitorChange } from "@vrata/shared-types";

import type { RoomMonitorMetadata } from "./room-monitor.js";
import type { PageSettingsResult } from "./storage-room-page-settings.js";

export function monitorPageChange(result: PageSettingsResult, image: boolean, at: number): RoomMonitorChange {
  const { kind } = result;
  return {
    operation: image ? "page-image" : "page-settings",
    result: kind === "updated" || kind === "unchanged" || kind === "conflict" ? kind : "rejected",
    at: new Date(at).toISOString()
  };
}

export async function saveMonitorChange(client: PoolClient, roomId: string, change: RoomMonitorChange): Promise<void> {
  await client.query(`insert into room_monitor_changes (room_id,operation,result,at) values ($1,$2,$3,$4)
    on conflict (room_id) do update set operation=excluded.operation,result=excluded.result,at=excluded.at`,
  [roomId, change.operation, change.result, change.at]);
}

export async function readPostgresRoomMonitor(client: PoolClient, roomId: string): Promise<RoomMonitorMetadata> {
  const { rows: [snapshot] } = await client.query<{
    sceneVersion: string | null;
    sceneUrl: string | null;
    libraryVersion: string | null;
    enabledPluginCount: number;
    operation: RoomMonitorChange["operation"] | null;
    result: RoomMonitorChange["result"] | null;
    at: Date | null;
  }>(`
    select coalesce(private.version_id::text, (
             select min(b.version) from (select version from scene_bundles
             where public_url=r.scene_bundle_url limit 2) b having count(*)=1
           )) as "sceneVersion", coalesce(r.reference_scene_archive_url,r.scene_bundle_url) as "sceneUrl", scene.version as "libraryVersion",
           (select count(*)::integer from room_plugin_bindings b
             join room_plugin_packages p using (tenant_id,room_id,package_id)
             where b.tenant_id=r.tenant_id and b.room_id=r.room_id and b.enabled and p.state='ready') as "enabledPluginCount",
           change.operation, change.result, change.at
      from rooms r
      left join integration_private_room_versions private on private.room_id=r.room_id and private.tenant_id=r.tenant_id and private.published
      left join room_scene_versions scene on scene.room_id=r.room_id and scene.tenant_id=r.tenant_id
        and scene.archive_sha256=split_part(coalesce(r.reference_scene_archive_url,r.scene_bundle_url),'/',6)
      left join room_monitor_changes change on change.room_id=r.room_id
     where r.room_id=$1`, [roomId]);
  return {
    sceneVersion: roomSceneHashFromManifestPath(roomId, snapshot?.sceneUrl) ? snapshot?.libraryVersion ?? null : snapshot?.sceneVersion ?? null,
    enabledPluginCount: snapshot?.enabledPluginCount ?? null,
    lastChange: snapshot?.operation && snapshot.result && snapshot.at
      ? { operation: snapshot.operation, result: snapshot.result, at: snapshot.at.toISOString() } : null
  };
}
