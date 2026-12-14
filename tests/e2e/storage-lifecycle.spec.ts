import { expect, test } from "@playwright/test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createExternalAuthorProject, privateHttp, bearer, pluginPath, inviteTokenFromLink } from "./plugin-author-scenarios";
import { startRoomPluginFixture, createOwnedPluginRoom, enterPluginRoom, expectPluginStatus, installPluginArtifact, bindPluginArtifact } from "./room-plugin-fixture";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("demo lifecycle retains exact plugin versions, notes, PDF and access after restart; CLI cleanup preserves neighbours and SDK", async ({ browser }) => {
  test.setTimeout(240_000);
  const demo = await import(pathToFileURL(resolve("tools/public-demo.mjs")).href);
  const fixture = await startRoomPluginFixture(2);
  const directory = await mkdtemp(join(tmpdir(), "vrata-t15-demo-"));
  const stateFile = join(directory, "state.json");
  const core = { stateFile, adminToken: fixture.adminToken, baseUrl: fixture.origin };
  let actor: Awaited<ReturnType<typeof enterPluginRoom>> | undefined;
  let author: Awaited<ReturnType<typeof createExternalAuthorProject>> | undefined;
  let other: string | undefined;
  try {
    await demo.seedPublicDemo(core);
    const state = await demo.readPublicDemoState(stateFile);
    const sdkManifest = await (await fetch(`${fixture.origin}/assets/plugin-sdk/releases.json`)).json();
    const sdkUrl = sdkManifest.releases.find((release: any) => release.version === "0.1.0").url;
    const sdk = Buffer.from(await (await fetch(new URL(sdkUrl, fixture.origin))).arrayBuffer());
    author = await createExternalAuthorProject(sdk);
    const first = await author.build("external.lifecycle", "1.0.0");
    const second = await author.build("external.lifecycle", "1.1.0");
    actor = await enterPluginRoom(browser, fixture, state.roomId);
    const p1 = await installPluginArtifact(fixture, actor, first);
    const p2 = await installPluginArtifact(fixture, actor, second);
    await bindPluginArtifact(fixture, actor, p2, 0, "Lifecycle survives restart");
    await expectPluginStatus(actor.page, "initial", "Lifecycle survives restart");
    other = await createOwnedPluginRoom(fixture);
    const preserved = await privateHttp(fixture.origin, pluginPath(other, "packages"), "POST", { "x-vrata-admin-token": fixture.adminToken }, first.bytes);
    expect(preserved.status).toBe(201);
    const before = await privateHttp(fixture.origin, pluginPath(state.roomId, "packages"), "GET", bearer(actor.session.token));
    expect(before.status).toBe(200);
    await fixture.restartApi();
    await expect(demo.checkPublicDemo(core)).resolves.toMatchObject({ prepared: true });
    const after = await privateHttp(fixture.origin, pluginPath(state.roomId, "packages"), "GET", bearer(actor.session.token));
    expect(after.status).toBe(200);
    expect(after.json()).toEqual(before.json());
    for (const pkg of [p1, p2]) expect(pkg.version).toMatch(/^1\./);
    const content = await privateHttp(fixture.origin, pluginPath(state.roomId, `packages/${p2.packageId}/content`), "GET", bearer(actor.session.token));
    expect(content.status).toBe(200); expect(content.bytes.equals(second.bytes)).toBe(true);
    const guestInvite = state.resources.invites.find((invite: any) => invite.role === "guest");
    const guest = await privateHttp(fixture.origin, "/api/tokens/state", "POST", {}, {
      identityProtocolVersion: 2, roomId: state.roomId, displayName: "Lifecycle guest", inviteToken: inviteTokenFromLink(guestInvite.inviteLink)
    });
    expect(guest.status).toBe(200);
    expect((await privateHttp(fixture.origin, pluginPath(state.roomId, "packages"), "GET", bearer(guest.json<any>().token))).status).toBe(403);
    await actor.context.close(); actor = undefined;
    await demo.cleanupPublicDemo(core);
    await expect(access(stateFile)).rejects.toThrow();
    const record = await readFile(demo.publicDemoCleanupRecordPath(stateFile), "utf8");
    expect(record.includes("inviteLink") || record.includes("Lifecycle survives restart") || record.includes("identityCredential")).toBe(false);
    expect((await privateHttp(fixture.origin, pluginPath(other, "packages"), "GET", { "x-vrata-admin-token": fixture.adminToken })).json<any>().packages).toHaveLength(1);
    const sdkAfter = await fetch(new URL(sdkUrl, fixture.origin));
    expect(sdkAfter.status).toBe(200); expect(Buffer.from(await sdkAfter.arrayBuffer()).equals(sdk)).toBe(true);
    await expect(demo.cleanupPublicDemo({ ...core, stateFile: demo.publicDemoCleanupRecordPath(stateFile) })).resolves.toMatchObject({ cleaned: true });
    // A prior CLI version or an explicit End can leave a retry record without pluginsCleaned.
    // Never reactivate the room merely to regain author access for cleanup.
    const endedFile = join(directory, "ended.json");
    await demo.seedPublicDemo({ ...core, stateFile: endedFile });
    const ended = await demo.readPublicDemoState(endedFile);
    const endedPackage = await privateHttp(fixture.origin, pluginPath(ended.roomId, "packages"), "POST", { "x-vrata-admin-token": fixture.adminToken }, first.bytes);
    expect(endedPackage.status).toBe(201);
    expect((await privateHttp(fixture.origin, `/api/rooms/${ended.roomId}/session-control/end`, "POST", { "x-vrata-admin-token": fixture.adminToken })).status).toBe(200);
    await expect(demo.cleanupPublicDemo({ ...core, stateFile: endedFile })).resolves.toMatchObject({ cleaned: true });
  } finally {
    await actor?.context.close();
    const cleanup = await access(stateFile).then(() => stateFile, () => demo.publicDemoCleanupRecordPath(stateFile));
    if (await access(cleanup).then(() => true, () => false)) await demo.cleanupPublicDemo({ ...core, stateFile: cleanup });
    if (other) await privateHttp(fixture.origin, `/api/rooms/${other}`, "DELETE", { "x-vrata-admin-token": fixture.adminToken });
    await author?.close(); await fixture.close(); await rm(directory, { recursive: true, force: true });
  }
});
