import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type DocumentObjectStores } from "./document-storage.js";
import { moveLegacyDocuments, ORPHAN_MIN_AGE_MS, type DocumentRowSource, type DocumentRowState } from "./document-storage-move.js";
import { sha256Hex } from "./uploaded-object-storage.js";

type LocalStorage = Extract<DocumentObjectStores["current"], { type: "local" }>;
async function localStores(t: TestContext): Promise<{ current: LocalStorage; legacy: LocalStorage }> {
  const root = await mkdtemp(join(tmpdir(), "vrata-document-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const local = { type: "local" as const, provider: "minio-default" as const, publicBaseUrl: "https://private-storage.invalid/" };
  return { current: { ...local, root: join(root, "private") }, legacy: { ...local, root: join(root, "public") } };
}

async function putLegacy(stores: { legacy: { root: string } }, key: string, bytes: Buffer, ageMs = ORPHAN_MIN_AGE_MS * 2): Promise<void> {
  const file = join(stores.legacy.root, key);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  const time = new Date(Date.now() - ageMs);
  await utimes(file, time, time);
}

const exists = (path: string) => readFile(path).then(() => true, () => false);

function rowSource(rows: Map<string, DocumentRowState>, hooks: { beforeCurrent?: (key: string, call: number) => void } = {}): DocumentRowSource {
  let calls = 0;
  return {
    async snapshot() { return new Map(rows); },
    async current(key) { hooks.beforeCurrent?.(key, ++calls); return rows.get(key) ?? null; }
  };
}
const row = (bytes: Buffer, live = true): DocumentRowState => ({ live, sizeBytes: bytes.length, checksum: `sha256:${sha256Hex(bytes)}`, contentType: "application/pdf" });

test("a document deleted while it is copied does not keep a private copy", async t => {
  const stores = await localStores(t);
  const bytes = Buffer.from("deleted during the move"), key = "documents/t/r/doc/a.pdf";
  await putLegacy(stores, key, bytes);
  const rows = new Map([[key, row(bytes)]]);
  // The first current() read sees the live row; the deletion's tombstone commits before the re-check.
  const counts = await moveLegacyDocuments(stores, rowSource(rows, { beforeCurrent: (_, call) => { if (call === 2) rows.set(key, row(bytes, false)); } }),
    { prefix: "documents/", confirm: true });
  assert.equal(counts.moved, 0); assert.equal(counts.deletedTombstoned, 1); assert.equal(counts.remaining, 0);
  assert.equal(await exists(join(stores.current.root, key)), false);
  assert.equal(await exists(join(stores.legacy.root, key)), false);
});
