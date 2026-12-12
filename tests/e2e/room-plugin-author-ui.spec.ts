import { test, expect } from "@playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { randomUUID } from "node:crypto";
import { bearer, createExternalAuthorProject, downloadPublicSdk, nativeMarker, pluginPath, privateHttp } from "./plugin-author-scenarios";
import { enterOwnedPluginRoom, enterPluginRoom, expectPluginStatus, startRoomPluginFixture, useOwnedActor } from "./room-plugin-fixture";
import { uploadThroughUi, chooseVersion, act } from "./plugin-author-ui";
import { observeFunctionalClient, writeFunctionalDiagnostics, type FunctionalObservation } from "./functional-diagnostics";

// Room invitations, RS2 and private config must never enter trace/video/snapshots.
test.use({ trace: "off", screenshot: "off", video: "off" });

const statusBody = (suffix: string) =>
  `export function init(context: RoomPluginContext) { return context.sdk.status.set(String(context.config.greeting) + ${JSON.stringify(suffix)}); }`;

test("an owner manages external behaviors in the space admin; Host keeps fallback and a Member sees changes live", async ({ browser }) => {
  test.setTimeout(480_000); const value = await startRoomPluginFixture(2);
  let author: Awaited<ReturnType<typeof createExternalAuthorProject>> | undefined;
  const diagnostics: FunctionalObservation[] = [];
  try {
    // External SDK compilation is setup, not room interaction. Do it before
    // opening real 3D clients; no engine rebuild, lease/VM guard or budget changes.
    author = await createExternalAuthorProject(await downloadPublicSdk(value.origin));
    const id = `external.t08-${randomUUID().replaceAll("-", "")}`;
    const secondId = `external.t08b-${randomUUID().replaceAll("-", "")}`;
    const v1 = await author.build(id, "1.0.0", ["status.set"], statusBody(" v1"));
    const v2 = await author.build(id, "1.0.1", ["status.set", "seating.cancelPendingOwnClaim"], statusBody(" v2"));
    const secondArtifact = await author.build(secondId, "1.0.0", ["status.set"], statusBody(" second"));
    const prepare = async (_context: unknown, page: Parameters<typeof observeFunctionalClient>[0]) => { diagnostics.push(await observeFunctionalClient(page)); };
    const host = await enterOwnedPluginRoom(browser, value, prepare);
    await useOwnedActor(host, async () => {
      const member = await enterPluginRoom(browser, value, host.roomId, "member", "Owned plugin runtime Member", prepare);
      let adminContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
      try {
        const hostPanel = host.page.locator("#room-plugin-author");
        await openMeetingPanel(host.page, "room");
        await expect(hostPanel).toBeVisible({ timeout: 15_000 });
        await expect(hostPanel).toContainText("No packages uploaded");
        await expect(host.page.locator("#room-space-admin")).toBeHidden();
        await expect(member.page.locator("#room-plugin-author")).toHaveAttribute("hidden", "");
        await expect(member.page.locator("#room-space-admin")).toBeHidden();
        expect(member.requests.workers).toBe(0); expect(member.requests.wasm).toBe(0);

        const control = await privateHttp(value.origin, `/api/rooms/${host.roomId}/session-control`, "GET", bearer(host.session.token));
        expect(control.status).toBe(200);
        const authority = control.json<{ authorityRevision?: number; revision?: number }>();
        const assigned = await privateHttp(value.origin, `/api/rooms/${host.roomId}/owner/assign-first`, "POST", host.admin, {
          participantId: host.session.participantId, expectedRevision: authority.authorityRevision ?? authority.revision ?? 0
        });
        expect(assigned.status).toBe(201);
        await expect(hostPanel).toBeHidden({ timeout: 15_000 });
        await expect(host.page.locator("#room-space-admin")).toBeVisible();
        await expect(host.page.locator("#room-space-admin")).toHaveAttribute("href", `/rooms/${host.roomId}/admin?lang=en`);

        adminContext = await browser.newContext({ viewport: { width: 800, height: 500 }, deviceScaleFactor: .4 });
        const admin = await adminContext.newPage();
        const adminRequests = { workers: 0, wasm: 0 };
        admin.on("request", request => {
          const path = new URL(request.url()).pathname;
          if (/room-plugin-(?:worker|kernel)-/.test(path)) adminRequests.workers++;
          if (/emscripten.*\.wasm$/.test(path)) adminRequests.wasm++;
        });
        await admin.addInitScript(({ roomId, identityCredential }) => {
          sessionStorage.setItem(`vrata.identity.v2.${encodeURIComponent(roomId)}`, identityCredential);
        }, { roomId: host.roomId, identityCredential: host.session.identityCredential });
        await admin.goto(`${value.origin}/rooms/${host.roomId}/admin?lang=en`);
        await admin.getByRole("button", { name: "Sign in with saved access" }).click();
        const panel = admin.locator(".room-page-plugins .room-plugin-author"), message = admin.locator(".room-plugin-author-message");
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect(panel).toContainText("No packages uploaded");

        await uploadThroughUi(admin, v1);
        const entry = admin.locator(`[data-plugin-id="${id}"]`);
        await expect(entry).toContainText("Not enabled in this room"); await expect(entry).toContainText("status.set");
        await expect(entry.locator('[data-capability="status.set"]')).not.toBeChecked();

        // Missing required settings and unconfirmed permissions never reach a binding write.
        await act(admin, entry, "enable", "Check the settings");
        await entry.locator('[data-config-key="greeting"]').fill("<b>Hello</b>");
        await entry.locator('[data-capability="status.set"]').check();
        for (const observation of diagnostics) observation.mark("first-enable-click");
        await act(admin, entry, "enable", "Behavior enabled");
        for (const observation of diagnostics) observation.mark("first-enable-ui-ack");
        await expectPluginStatus(member.page, "member-first-enable", "<b>Hello</b> v1", 45_000);
        await expectPluginStatus(host.page, "host-first-enable", "<b>Hello</b> v1");
        await writeFunctionalDiagnostics("F4-first-enable", await Promise.all(diagnostics.map(value => value.snapshot())));
        expect(await member.page.locator("#room-plugin-status-list b").count()).toBe(0);
        expect(member.requests.workers).toBeGreaterThan(0);

        await uploadThroughUi(admin, v2);
        await chooseVersion(entry, "1.0.1");
        await expect(entry.locator('[data-capability="status.set"]')).toBeChecked();
        await expect(entry.locator('[data-capability="seating.cancelPendingOwnClaim"]')).not.toBeChecked();
        await expect(entry.locator('[data-config-key="greeting"]')).toHaveValue("<b>Hello</b>");

        const pageToken = await admin.evaluate(roomId => {
          const saved = sessionStorage.getItem(`vrata.room-page-session.${encodeURIComponent(roomId)}`);
          return saved ? JSON.parse(saved).token as string : "";
        }, host.roomId);
        expect(pageToken.startsWith("rp1.")).toBe(true);
        const pagePath = (suffix: string) => `/api/v1/rooms/${encodeURIComponent(host.roomId)}/admin/plugins/${suffix}`;
        const pageLibrary = (await privateHttp(value.origin, pagePath("packages"), "GET", bearer(pageToken)))
          .json<{ revision: number; packages: Array<{ pluginId: string; packageId: string; version: string; artifactSha256: string }> }>();
        const candidate = pageLibrary.packages.find(item => item.pluginId === id && item.version === "1.0.1")!;
        const withoutApproval = await privateHttp(value.origin, pagePath(`bindings/${id}`), "PUT", bearer(pageToken), {
          expectedRevision: pageLibrary.revision, packageId: candidate.packageId, version: candidate.version,
          artifactSha256: candidate.artifactSha256, enabled: true, config: { greeting: "<b>Hello</b>" },
          approvedCapabilities: ["status.set", "seating.cancelPendingOwnClaim"]
        });
        const denial = withoutApproval.json<{ error: string }>();
        expect(withoutApproval.status, denial.error).toBe(403);
        expect(denial.error).toBe("plugin_capability_approval_required");

        await entry.locator('[data-capability="seating.cancelPendingOwnClaim"]').check();
        await act(admin, entry, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-update", "<b>Hello</b> v2");
        await chooseVersion(entry, "1.0.0");
        await act(admin, entry, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-rollback", "<b>Hello</b> v1");
        await expect(entry).toContainText("Enabled, version 1.0.0");

        // A write made elsewhere replaces stale typed values instead of being overwritten by them.
        await entry.locator('[data-config-key="greeting"]').fill("typed but not saved");
        const library = (await privateHttp(value.origin, pluginPath(host.roomId, "packages"), "GET", bearer(host.session.token)))
          .json<{ revision: number; bindings: Array<{ pluginId: string; packageId: string; version: string; artifactSha256: string }> }>();
        const current = library.bindings.find(binding => binding.pluginId === id)!;
        const external = await privateHttp(value.origin, pluginPath(host.roomId, `bindings/${id}`), "PUT", bearer(host.session.token), {
          expectedRevision: library.revision, packageId: current.packageId, version: current.version, artifactSha256: current.artifactSha256,
          enabled: true, config: { greeting: "Changed elsewhere" }, approvedCapabilities: ["status.set"] });
        expect(external.status).toBe(200);
        await expect(entry.locator('[data-config-key="greeting"]')).toHaveValue("Changed elsewhere", { timeout: 15_000 });
        await expectPluginStatus(member.page, "member-external-write", "Changed elsewhere v1");

        await chooseVersion(entry, "1.0.1");
        await act(admin, entry, "delete", "Package version deleted");
        await expect(entry.locator('[data-role="version"] option')).toHaveCount(1);
        await expect(entry.locator('[data-action="delete"]')).toHaveCount(0);

        await adminContext.setOffline(true);
        await expect(message).toContainText("Offline", { timeout: 10_000 });
        await expect(entry.locator('[data-action="disable"]')).toBeDisabled();
        await adminContext.setOffline(false);
        await expect(admin.locator(`[data-plugin-id="${id}"] [data-action="disable"]`)).toBeEnabled({ timeout: 30_000 });

        await act(admin, entry, "disable", "Behavior disabled");
        await expect(member.page.locator("#room-plugin-status-list")).not.toContainText("Changed elsewhere", { timeout: 15_000 });
        await expect(entry).toContainText("Disabled, version 1.0.0");

        // A second external package ID runs through the same SDK without any platform build.
        await uploadThroughUi(admin, secondArtifact);
        const second = admin.locator(`[data-plugin-id="${secondId}"]`);
        await second.locator('[data-config-key="greeting"]').fill("Second");
        await second.locator('[data-capability="status.set"]').check();
        await act(admin, second, "enable", "Behavior enabled");
        await expectPluginStatus(member.page, "member-second-package", "Second second");

        await act(admin, entry, "unbind", "Behavior removed");
        await expect(entry).toContainText("Not enabled in this room");
        await act(admin, entry, "delete", "Package version deleted");
        await expect(entry).toHaveCount(0);
        await expect(member.page.locator("#room-plugin-status-list")).toContainText("Second second");
        for (const page of [host.page, member.page]) expect(await page.evaluate(marker => Reflect.has(window, marker), nativeMarker)).toBe(false);
        expect(adminRequests.workers).toBe(0); expect(adminRequests.wasm).toBe(0);
        await author!.assertNotExecuted();
      } catch (error) {
        await writeFunctionalDiagnostics("F4-before-cleanup", await Promise.all(diagnostics.map(value => value.snapshot())));
        throw error;
      } finally { await Promise.all([member.context.close(), adminContext?.close()]); }
    });
  } finally {
    await Promise.allSettled(diagnostics.map(value => value.close()));
    await author?.close(); await value.close();
  }
});
