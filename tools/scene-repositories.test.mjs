import assert from "node:assert/strict";
import test from "node:test";
import { parseSceneRepositoriesLock } from "./scene-repositories.mjs";

const personal = { repository: "vrata-labs/personal-workspace-v1", commitSha: "a".repeat(40) };
const parse = repositories => parseSceneRepositoriesLock({ schemaVersion: 1, repositories });

test("CI lock rejects mutable revisions, unsafe checkout paths and duplicate repositories", () => {
  for (const repository of ["../repo", "owner/..", "owner/repo/extra", "owner/repo%2fother", "owner/repo?ref=main", "owner/repo\n"]) {
    assert.throws(() => parse([{ ...personal, repository }]), /invalid_scene_repository/);
  }
  for (const commitSha of ["main", "v1.0.0", "a".repeat(39), "a".repeat(40)+"\n"]) {
    assert.throws(() => parse([{ ...personal, commitSha }]), /invalid_scene_repository_commit/);
  }
  assert.throws(() => parse([]), /empty_scene_repositories_lock/);
  assert.throws(() => parse([personal, personal]), /duplicate_scene_repository_revision/);
  assert.throws(() => parse([personal, { ...personal, repository: personal.repository.toUpperCase() }]), /duplicate_scene_repository_revision/);
  assert.throws(() => parseSceneRepositoriesLock({ schemaVersion: 2, repositories: [personal] }), /invalid_scene_repositories_lock/);
});
