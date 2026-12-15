import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

import { validCounter, validId } from "./identity/authority.js";
import { readRoomPageImageUpload } from "./room-page-images.js";
import { validRoomPageDescription } from "./storage-room-page-settings.js";
import { PostgresStorage } from "./storage.js";

export async function runBuiltInRoomPageCommand(argv: string[], input: Readable, env = process.env) {
  const [action, tenantId, roomId, expectedSha, revisionArg, description, contentType] = argv;
  if (!((action === "status" && argv.length === 4) || (action === "publish" && argv.length === 7))
    || !validId(tenantId) || !validId(roomId)) throw new Error("invalid_builtin_room_page_arguments");
  if (!expectedSha || !/^[a-f0-9]{40}$/.test(expectedSha) || expectedSha !== env.VRATA_DEPLOY_SHA) {
    throw new Error("builtin_room_page_image_mismatch");
  }
  if (!env.POSTGRES_URL) throw new Error("builtin_room_page_postgres_required");

  const pool = new Pool({ connectionString: env.POSTGRES_URL, connectionTimeoutMillis: 10_000 });
  try {
    const storage = new PostgresStorage(pool);
    if (action === "status") {
      return { tenantId, roomId, imageSha: expectedSha, ...await storage.configureBuiltInRoomPage(tenantId, roomId) };
    }
    const expectedRevision = Number(revisionArg);
    if (revisionArg !== String(expectedRevision) || !validCounter(expectedRevision)
      || !validRoomPageDescription(description) || !description.trim() || !contentType) {
      throw new Error("invalid_builtin_room_page_publication");
    }
    const image = await readRoomPageImageUpload(input, contentType);
    return { tenantId, roomId, imageSha: expectedSha,
      ...await storage.configureBuiltInRoomPage(tenantId, roomId, { expectedRevision, description, image }) };
  } finally { await pool.end(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runBuiltInRoomPageCommand(process.argv.slice(2), process.stdin).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error instanceof Error ? error.message : "builtin_room_page_command_failed");
    process.exitCode = 1;
  });
}
