import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { expect, type APIRequestContext, type Page } from "playwright/test";
import type { AuthorHttpPackage, AuthorHttpResponse, AuthorHttpSession, startAuthorHttpFixture } from "../../apps/api/src/plugins/author-http.test-helper.js";

export const publicSdkSha256 = "c301002fb1fdbd3eb1c4aad396adef4e0160d450051f1a3ee5e9ae84b66a7896";
export const nativeMarker = "__T05_NATIVE_AUTHOR_EXECUTED__";
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
export const pluginPath = (roomId: string, suffix: string) => `/api/rooms/${encodeURIComponent(roomId)}/plugins/${suffix}`;

/** A valid v2 upload must be refused without leaving a package or executable binding. */
export async function assertReadOnlyPlugins(origin: string, roomId: string, token: string, artifact: Buffer) {
  const call = (path: string, bytes?: Buffer) => privateHttp(origin, pluginPath(roomId, path),
    bytes ? "POST" : "GET", bearer(token), bytes);
  assertDenied(await call("packages?schemaVersion=2", artifact), 409, "plugin_invalid_transition");
  for (const path of ["packages?schemaVersion=2", "runtime?schemaVersion=2&publicInputs=1"]) {
    const response = await call(path);
    expect(response.status).toBe(200);
    const view = response.json<{ schemaVersion: number; bindings: unknown[]; packages?: unknown[]; local?: unknown }>();
    expect(view.schemaVersion).toBe(2);
    expect(view.local).toBeUndefined();
    expect(view.bindings.length).toBe(0);
    if (path.startsWith("packages")) expect(view.packages?.length).toBe(0);
  }
}

/** Public author acceptance on an activated floor, through HTTP only: genuine v2 invitations, an
 * external CLI artifact and owned cleanup. Storage and quota internals stay in isolated tests. */
export async function runFloorTwoAuthorRoutes(origin: string, admin: Record<string, string>, page: Page, sdk: Buffer): Promise<void> {
  const tenantId = `plugin-author-floor-two-${randomUUID()}`;
  let tenantCreated = false, roomId: string | undefined;
  const inviteIds: string[] = [];
  let author: Awaited<ReturnType<typeof createExternalAuthorProject>> | undefined;
  try {
    expect((await privateHttp(origin, "/api/tenants", "POST", admin, { tenantId, name: "Plugin author floor two" })).status).toBe(201);
    tenantCreated = true;
    const created = await privateHttp(origin, "/api/rooms", "POST", admin, {
      tenantId, templateId: "meeting-room-basic", name: "Private plugin author fixture", visibility: "private", guestAllowed: true,
      features: { voice: false, screenShare: false, spatialAudio: false }
    });
    expect(created.status).toBe(201);
    const room = created.json<{ roomId: string }>().roomId; roomId = room;
    async function invite(role: string) {
      const invitation = await privateHttp(origin, `/api/rooms/${room}/invites`, "POST", admin, { role, waitingRoomEnabled: false, expiresInSeconds: 600 });
      expect(invitation.status).toBe(201);
      const value = invitation.json<{ inviteId: string; inviteLink: string }>(); inviteIds.push(value.inviteId);
      return inviteTokenFromLink(value.inviteLink);
    }
    const hostInvite = await invite("host");
    // A legacy-shaped admission is refused before any identity or Host slot is issued.
    const legacy = await privateHttp(origin, "/api/tokens/state", "POST", {}, { roomId: room, participantId: `legacy-${randomUUID()}`,
      displayName: "Legacy plugin Host", inviteToken: hostInvite });
    expect(legacy.status).toBe(426);
    expect(legacy.bytes.toString("utf8") === JSON.stringify({ error: "identity_required", reason: "identity_upgrade_required" })).toBe(true);
    async function session(inviteToken: string, role: string) {
      const admitted = await privateHttp(origin, "/api/tokens/state", "POST", {},
        { identityProtocolVersion: 2, roomId: room, displayName: `Plugin ${role}`, inviteToken });
      expect(admitted.status).toBe(200);
      const value = admitted.json<AuthorHttpSession>();
      expect(value.token.startsWith("rs2.") && value.role === role).toBe(true);
      return value;
    }
    const host = await session(hostInvite, "host");
    const member = await session(await invite("member"), "member");
    const guest = await session(await invite("guest"), "guest");
    const privateValues = [host.token, host.identityCredential, member.token, member.identityCredential, guest.token, guest.identityCredential];
    const call = (actor: AuthorHttpSession, suffix: string, method = "GET", body?: unknown) =>
      privateHttp(origin, pluginPath(room, suffix), method, bearer(actor.token), body);

    author = await createExternalAuthorProject(sdk);
    const artifact = await author.build(`external.floor-two-${randomUUID().replaceAll("-", "")}`);
    const uploaded = await call(host, "packages", "POST", artifact.bytes);
    expect(uploaded.status).toBe(201);
    const dto = uploaded.json<{ package: AuthorHttpPackage }>(); assertPublicDto(dto, privateValues);
    const pkg = dto.package;
    expect(pkg.pluginId === artifact.pluginId && pkg.artifactSha256 === artifact.artifactSha256 && pkg.state === "ready").toBe(true);
    const content = `packages/${pkg.packageId}/content`;
    assertDenied(await call(host, content), 403, "plugin_content_not_bound");
    const binding = { expectedRevision: 0, packageId: pkg.packageId, version: pkg.version, artifactSha256: pkg.artifactSha256,
      enabled: true, config: { greeting: "Shared floor two" }, approvedCapabilities: ["status.set"] };
    const bound = await call(host, `bindings/${pkg.pluginId}`, "PUT", binding);
    expect(bound.status).toBe(200); expect(bound.json<{ revision: number }>().revision).toBe(1);

    const navigation = await page.goto(`${origin}/rooms/${room}`, { waitUntil: "domcontentloaded" }).catch(() => {
      throw new Error("plugin_author_floor_two_room_shell_navigation_failed");
    });
    expect(navigation?.status()).toBe(200);
    for (const actor of [member, guest]) {
      const runtime = await call(actor, "runtime"); expect(runtime.status).toBe(200);
      const snapshot = runtime.json<{ revision: number; bindings: Array<{ pluginId: string; artifactSha256: string }> }>();
      assertPublicDto(snapshot, privateValues);
      expect(snapshot.revision === 1 && snapshot.bindings.length === 1 && snapshot.bindings[0].artifactSha256 === pkg.artifactSha256).toBe(true);
      const raw = await call(actor, content); expect(raw.status).toBe(200);
      expect(raw.bytes.equals(artifact.bytes) && raw.headers["x-content-type-options"] === "nosniff"
        && raw.headers["content-security-policy"].startsWith("sandbox;")).toBe(true);
      const downloaded = await browserContent(page, pluginPath(room, content), actor.token);
      expect(downloaded.status === 200 && downloaded.artifactSha256 === pkg.artifactSha256 && !downloaded.nativeExecuted).toBe(true);
      for (const [suffix, method, body] of [["packages", "GET", undefined], ["packages", "POST", artifact.bytes],
        [`bindings/${pkg.pluginId}`, "PUT", { ...binding, expectedRevision: 1 }]] as const) {
        assertDenied(await call(actor, suffix, method, body), 403, "plugin_author_forbidden");
      }
    }
    // Runtime reads need an admitted session; an administrator token is not one.
    for (const suffix of ["runtime", content]) {
      assertDenied(await privateHttp(origin, pluginPath(room, suffix), "GET", admin), 401, "identity_required");
    }
    const unbound = await call(host, `bindings/${pkg.pluginId}`, "DELETE", { expectedRevision: 1 });
    expect(unbound.status).toBe(200); expect(unbound.json<{ revision: number }>().revision).toBe(2);
    assertDenied(await call(guest, content), 403, "plugin_content_not_bound");
    expect((await call(host, `packages/${pkg.packageId}`, "DELETE")).status).toBe(200);
    const library = await call(host, "packages"); expect(library.status).toBe(200);
    expect(library.json<{ packages: unknown[]; bindings: unknown[] }>().packages.length).toBe(0);
    await author.assertNotExecuted();
    expect(await page.evaluate(marker => Reflect.has(globalThis, marker), nativeMarker)).toBe(false);
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    let failed = false;
    try { await author?.close(); } catch { failed = true; }
    for (const inviteId of inviteIds) {
      try { expect((await privateHttp(origin, `/api/rooms/${roomId}/invites/${inviteId}/revoke`, "POST", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (roomId) {
      try { expect((await privateHttp(origin, `/api/rooms/${roomId}`, "DELETE", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (tenantCreated) {
      try { expect((await privateHttp(origin, `/api/tenants/${tenantId}`, "DELETE", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (failed) throw new Error("plugin_author_floor_two_owned_resources_cleanup_failed");
  }
}

export function inviteTokenFromLink(link: string): string {
  try {
    const token = new URL(link).searchParams.get("invite");
    if (token) return token;
  } catch { /* Do not put a malformed private invitation URL in an exception. */ }
  throw new Error("plugin_author_invitation_link_invalid");
}

// Native fetch avoids retaining private request bodies/credentials in Playwright API call logs.
// Assertions and failures deliberately expose only statuses, revisions, hashes and fixed codes.
export async function privateHttp(origin: string, path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown): Promise<AuthorHttpResponse> {
  try {
    const binary = body instanceof Uint8Array;
    const response = await fetch(new URL(path, origin), {
      method, redirect: "error", headers: { ...(body === undefined ? {} : { "content-type": binary ? "application/octet-stream" : "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: binary ? new Uint8Array(body) : JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: Object.fromEntries(response.headers), bytes, json: <T>() => {
      try { return JSON.parse(bytes.toString("utf8")) as T; }
      catch { throw new Error("plugin_author_invalid_json_response"); }
    } };
  } catch { throw new Error("plugin_author_http_transport_failed"); }
}

export function assertDenied(response: AuthorHttpResponse, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.bytes.toString("utf8") === JSON.stringify({ error: code })).toBe(true);
  for (const header of ["content-disposition", "x-artifact-sha256", "etag"]) expect(response.headers[header] === undefined).toBe(true);
}

export function assertPublicDto(value: unknown, privateValues: string[] = []): void {
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      expect(/storage.?key|backend.?fingerprint|credential|secret|password|access.?key|tenantId|roomId|^entry$/i.test(key)).toBe(false);
      walk(child);
    }
  };
  walk(value);
  const text = JSON.stringify(value);
  expect(["rs2.", "ri2.", "room-plugins/", nativeMarker, ...privateValues].some(item => item.length > 0 && text.includes(item))).toBe(false);
}

export async function startIsolatedAuthorApi(floor: 1 | 2 = 2) {
  if (!process.env.VRATA_TEST_POSTGRES_URL) throw new Error("plugin_author_requires_isolated_postgres_including_ci");
  const cleanups: Array<() => unknown> = [];
  // The compiled Node helper uses only t.after(). Register it explicitly rather than
  // pretending Playwright TestInfo is a Node TestContext; run cleanup even on failed setup.
  const adapter = { after(callback: () => unknown) { cleanups.push(callback); } };
  const close = async () => {
    let failed = false;
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch { failed = true; }
    }
    if (failed) throw new Error("plugin_author_owned_fixture_cleanup_failed");
  };
  try {
    const helper: { startAuthorHttpFixture: typeof startAuthorHttpFixture } = await import(pathToFileURL(resolve("apps/api/dist/plugins/author-http.test-helper.js")).href);
    // Helper guards the policy relation's namespace before raising ONLY its own
    // fresh schema and checks the unchanged public floor during cleanup.
    const fixture = await helper.startAuthorHttpFixture(adapter as TestContext, floor);
    return { ...fixture, close };
  } catch {
    await close();
    throw new Error("plugin_author_owned_fixture_setup_failed");
  }
}

export async function runFloorOneAuthorDenial(origin: string, admin: Record<string, string>, page: Page): Promise<void> {
  const tenantId = `plugin-author-denial-${randomUUID()}`;
  let tenantCreated = false, roomId: string | undefined;
  const inviteIds: string[] = [];
  try {
    expect((await privateHttp(origin, "/api/tenants", "POST", admin, { tenantId, name: "Plugin author floor-one denial" })).status).toBe(201);
    tenantCreated = true;
    const created = await privateHttp(origin, "/api/rooms", "POST", admin, {
      tenantId, templateId: "meeting-room-basic", name: "Private plugin denial fixture", visibility: "private", guestAllowed: true,
      features: { voice: false, screenShare: false, spatialAudio: false }
    });
    expect(created.status).toBe(201);
    roomId = created.json<{ roomId: string }>().roomId;
    const invitation = await privateHttp(origin, `/api/rooms/${roomId}/invites`, "POST", admin,
      { role: "host", waitingRoomEnabled: false, expiresInSeconds: 600 });
    expect(invitation.status).toBe(201);
    const invite = invitation.json<{ inviteId: string; inviteLink: string }>();
    inviteIds.push(invite.inviteId);
    const inviteToken = inviteTokenFromLink(invite.inviteLink);
    const participantId = `plugin-denial-${randomUUID()}`;
    const admitted = await privateHttp(origin, "/api/tokens/state", "POST", {},
      { roomId, participantId, displayName: "Legacy plugin Host", inviteToken });
    expect(admitted.status).toBe(200);
    const host = admitted.json<{ token: string; role: string }>();
    expect(host.role === "host").toBe(true);
    // Legacy is base64url(JSON).base64url(HMAC-SHA256), not a three-part JWT.
    // Check the exact two-part family and 43-character MAC without echoing it.
    expect(typeof host.token === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(host.token)).toBe(true);
    let claims: { role: string; roleSource: string; roomId: string; tenantId: string; participantId: string };
    try { claims = JSON.parse(Buffer.from(host.token.split(".")[0], "base64url").toString("utf8")); }
    catch { throw new Error("plugin_author_floor_one_legacy_claims_invalid"); }
    expect(claims.role === "host" && claims.roleSource === "trusted" && claims.roomId === roomId &&
      claims.tenantId === tenantId && claims.participantId === participantId).toBe(true);
    // Format/decoded claims do not prove authority: the server verifies this
    // Bearer's MAC and scope and resolves the active Host before plugin denial.
    const control = await privateHttp(origin, `/api/rooms/${roomId}/session-control`, "GET", bearer(host.token));
    expect(control.status).toBe(200);
    const state = control.json<{ participant: { participantId: string; role: string; status: string }; state: { hostParticipantId: string } }>();
    expect(state.participant.participantId === participantId && state.participant.role === "host" && state.participant.status === "active").toBe(true);
    expect(state.state.hostParticipantId === participantId).toBe(true);

    // Together, real v1 admission and plugin-family refusal prove floor=1.
    // Never read the internal service secret or mutate the shared policy.
    const packageId = randomUUID(), pluginId = "external.stage-denial";
    const entry = `globalThis.${nativeMarker} = true; export function init() {}`;
    const artifact = Buffer.from(JSON.stringify({ manifest: { schemaVersion: 1, sdkApiVersion: 1, id: pluginId,
      version: "1.0.0", displayName: "Denial fixture", requestedCapabilities: ["status.set"],
      configSchema: { greeting: { type: "string", required: true, minLength: 1, maxLength: 256 } },
      entrySha256: createHash("sha256").update(entry, "utf8").digest("hex") }, entry }));
    const binding = { expectedRevision: 0, packageId, version: "1.0.0", artifactSha256: sha256(artifact), enabled: true,
      config: { greeting: "PRIVATE_STAGING_DENIAL_CONFIG" }, approvedCapabilities: ["status.set"] };
    const routes = [["packages", "GET", undefined], ["packages", "POST", artifact], ["runtime", "GET", undefined],
      [`packages/${packageId}/content`, "GET", undefined], [`packages/${packageId}`, "DELETE", undefined],
      [`bindings/${pluginId}`, "PUT", binding], [`bindings/${pluginId}`, "DELETE", { expectedRevision: 0 }]] as const;
    for (const headers of [bearer(host.token), admin, {}, { cookie: `sessionToken=${host.token}` }, bearer(inviteToken)]) {
      for (const [suffix, method, body] of routes) {
        assertDenied(await privateHttp(origin, pluginPath(roomId, suffix), method, headers, body), 409, "plugin_identity_not_active");
      }
    }
    const navigation = await page.goto(`${origin}/rooms/${roomId}`, { waitUntil: "domcontentloaded" }).catch(() => {
      throw new Error("plugin_author_floor_one_room_shell_navigation_failed");
    });
    expect(navigation?.status()).toBe(200);
    // Browser byte transport also returns only the stable denial; no source eval.
    const sourceDenial = await page.evaluate(async ({ path, token, marker }) => {
      const response = await fetch(path, { credentials: "omit", headers: { authorization: `Bearer ${token}` } });
      const body = await response.json();
      return { status: response.status, denied: JSON.stringify(body) === JSON.stringify({ error: "plugin_identity_not_active" }),
        attachment: response.headers.has("content-disposition"), checksum: response.headers.has("x-artifact-sha256"),
        nativeExecuted: Reflect.has(globalThis, marker) };
    }, { path: pluginPath(roomId, `packages/${packageId}/content`), token: host.token, marker: nativeMarker }).catch(() => {
      throw new Error("plugin_author_floor_one_browser_denial_failed");
    });
    expect(sourceDenial.status).toBe(409); expect(sourceDenial.denied).toBe(true);
    expect(sourceDenial.attachment || sourceDenial.checksum || sourceDenial.nativeExecuted).toBe(false);
    expect((await privateHttp(origin, `/api/rooms/${roomId}/session-control`, "GET", bearer(host.token))).status).toBe(200);
    // Deleting only the owned room exercises indexed cleanup; an HTTP denial
    // alone is not evidence of DB/quota state or positive T01a author activation.
  } finally {
    await page.goto("about:blank").catch(() => undefined);
    let failed = false;
    for (const inviteId of inviteIds) {
      try { expect((await privateHttp(origin, `/api/rooms/${roomId}/invites/${inviteId}/revoke`, "POST", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (roomId) {
      try { expect((await privateHttp(origin, `/api/rooms/${roomId}`, "DELETE", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (tenantCreated) {
      try { expect((await privateHttp(origin, `/api/tenants/${tenantId}`, "DELETE", admin)).status).toBe(200); }
      catch { failed = true; }
    }
    if (failed) throw new Error("plugin_author_floor_one_owned_resources_cleanup_failed");
  }
}

const legacyDigests = {
  "0.1.0": publicSdkSha256,
  "0.2.0": "22789546969b069aa48b690558609c85ddd17107ed7f25c0359452c466995d89",
  "0.3.0": "98c93868d4efd7089a1700d6337633770da9901905707204b3f677ddd85c8f9f"
};

export async function downloadPublicSdk(request: APIRequestContext | string, version: keyof typeof legacyDigests = "0.1.0") {
  return (await downloadRelease(request, version)).bytes;
}

async function downloadRelease(request: APIRequestContext | string, pinned?: keyof typeof legacyDigests) {
  const get = async (path: string) => {
    if (typeof request !== "string") return request.get(path, { maxRedirects: 0 });
    const response = await privateHttp(request, path);
    return { status: () => response.status, headers: () => response.headers, json: async () => response.json<any>(), body: async () => response.bytes };
  };
  const manifestResponse = await get("/assets/plugin-sdk/releases.json");
  expect(manifestResponse.status()).toBe(200);
  const manifest = await manifestResponse.json();
  expect(manifest.schemaVersion).toBe(1);
  const version: string = pinned ?? manifest.current;
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const matches = manifest.releases.filter((row: { version: string }) => row.version === version);
  expect(matches.length).toBe(1);
  const [release] = matches;
  expect(release.package).toBe("@vrata/room-plugin-sdk");
  const hash: string = release.sha256;
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  if (pinned) {
    expect(hash).toBe(legacyDigests[pinned]);
  } else {
    // The example build and test owner run in Node. Trust the checked-in
    // release record independently of the server supplying the download.
    const registry = JSON.parse(await readFile("apps/runtime-web/public/assets/plugin-sdk/releases.json", "utf8"));
    expect(version).toBe(registry.current);
    expect(registry.releases).toContainEqual(release);
  }
  const url = `/assets/plugin-sdk/${version}/${hash}/vrata-room-plugin-sdk-${version}.tgz`;
  expect(release.url === url).toBe(true);
  const response = await get(url);
  expect(response.status()).toBe(200);
  expect(response.headers()["x-content-type-options"] === "nosniff").toBe(true);
  const bytes = await response.body();
  expect(bytes.byteLength > 0 && bytes.byteLength <= 1024 * 1024).toBe(true);
  expect(sha256(bytes)).toBe(hash);
  return { bytes, version };
}

type CliSummary = { ok: boolean; command: string; artifactSha256?: string; entrySha256: string; bytes: number };
export type ExternalArtifact = { bytes: Buffer; artifactSha256: string; entrySha256: string; pluginId: string; version: string; capabilities: string[] };

type ExampleName = "local-trainer" | "public-chart" | "chess" | "machine" | "vodohod";
export async function buildClientExample(request: APIRequestContext | string, name: ExampleName) {
  const { bytes, version } = await downloadRelease(request);
  const author = await createExternalAuthorProject(bytes, version);
  try { return await author.buildExample(name); }
  finally { await author.close(); }
}

export async function createExternalAuthorProject(sdk: Buffer, sdkVersion = "0.1.0") {
  const root = await mkdtemp(join(tmpdir(), "vrata-plugin-author-external-"));
  const close = () => rm(root, { recursive: true, force: true });
  const markerPath = join(root, "native-execution-marker");
  try {
    const outside = relative(await realpath(process.cwd()), await realpath(root));
    expect(outside.startsWith("..") || outside.startsWith("/")).toBe(true);
    await writeFile(join(root, "sdk.tgz"), sdk);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "external-room-author", private: true, type: "module",
      dependencies: { "@vrata/room-plugin-sdk": "file:./sdk.tgz" } }));

    async function run(command: string, args: string[], json: boolean, cwd = root): Promise<CliSummary | undefined> {
      // No inherited platform secrets, install scripts, private registry or monorepo resolution.
      const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, npm_config_cache: join(root, ".npm-cache"),
        npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
      return new Promise((resolveResult, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", settled = false;
        const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
        child.stderr.resume();
        child.stdout.on("data", data => { if (json) stdout = (stdout + String(data)).slice(0, 4096); });
        const fail = () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("plugin_author_external_tool_failed")); } };
        child.once("error", fail);
        child.once("exit", code => {
          if (code !== 0) { fail(); return; }
          if (settled) return;
          settled = true; clearTimeout(timer);
          if (!json) { resolveResult(undefined); return; }
          try { resolveResult(JSON.parse(stdout) as CliSummary); }
          catch { reject(new Error("plugin_author_cli_summary_invalid")); }
        });
      });
    }

    const install = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"];
    async function installSdk(directory: string, archive: string) {
      await run("npm", install, false, directory);
      const lock = JSON.parse(await readFile(join(directory, "package-lock.json"), "utf8"));
      expect(Object.entries(lock.packages).every(([name, row]) => {
        const pkg = row as { resolved?: string; link?: boolean };
        return name === "" || !pkg.link && (pkg.resolved === `file:${archive}` || pkg.resolved?.startsWith("https://registry.npmjs.org/") === true);
      })).toBe(true);
      const installed = JSON.parse(await readFile(join(directory, "node_modules/@vrata/room-plugin-sdk/package.json"), "utf8"));
      expect(installed.name === "@vrata/room-plugin-sdk" && installed.version === sdkVersion).toBe(true);
      expect(JSON.stringify(installed.dependencies) === JSON.stringify({ acorn: "8.18.0", esbuild: "0.25.12" })).toBe(true);
      expect(lock.packages["node_modules/@vrata/room-plugin-sdk"].resolved).toBe(`file:${archive}`);
    }
    await installSdk(root, "sdk.tgz");
    const cli = join(root, "node_modules/.bin/vrata-room-plugin");

    async function build(pluginId: string, version = "1.0.0", capabilities = ["status.set"], body?: string,
      configSchema: Record<string, unknown> = { greeting: { type: "string", required: true, minLength: 1, maxLength: 256 } }): Promise<ExternalArtifact> {
      // A native API evaluation would write an owned marker; a browser evaluation
      // would set the global marker. Building/parsing/downloading must do neither.
      const source = `import type { RoomPluginContext, RoomPluginEvent } from "@vrata/room-plugin-sdk";
globalThis.${nativeMarker} = true;
if (typeof process !== "undefined") process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "executed");
${body ?? `export function init(context: RoomPluginContext) { return context.sdk.status.set("Author example initialized"); }
export function onEvent(event: RoomPluginEvent, context: RoomPluginContext) {
  if (event.type === "room.ready") return context.sdk.status.set(String(context.config.greeting));
}
export function dispose() {}`}
`;
      await writeFile(join(root, "entry.ts"), source);
      await writeFile(join(root, "manifest.json"), JSON.stringify({ schemaVersion: 1, sdkApiVersion: 1, id: pluginId, version,
        displayName: "External author example", requestedCapabilities: capabilities,
        configSchema }));
      const bundle = (await run(cli, ["bundle", "--entry", "entry.ts", "--out", "entry.bundle.mjs"], true))!;
      expect(bundle.ok && bundle.command === "bundle").toBe(true);
      const entry = await readFile(join(root, "entry.bundle.mjs"));
      expect(sha256(entry)).toBe(bundle.entrySha256);
      expect(/\bimport\s|@vrata\/|runtime-web|workspace:/.test(entry.toString("utf8"))).toBe(false);
      const packed = (await run(cli, ["pack", "--manifest", "manifest.json", "--entry", "entry.bundle.mjs", "--out", "example.vrata-plugin.json"], true))!;
      const validated = (await run(cli, ["validate", "example.vrata-plugin.json"], true))!;
      expect(packed.ok && packed.command === "pack" && validated.ok && validated.command === "validate").toBe(true);
      const bytes = await readFile(join(root, "example.vrata-plugin.json"));
      expect(sha256(bytes)).toBe(packed.artifactSha256);
      expect(validated.artifactSha256).toBe(packed.artifactSha256);
      expect(validated.entrySha256).toBe(bundle.entrySha256);
      expect(bytes.byteLength).toBe(validated.bytes);
      await assertNotExecuted();
      return { bytes, artifactSha256: sha256(bytes), entrySha256: bundle.entrySha256, pluginId, version, capabilities };
    }
    async function assertNotExecuted() {
      let exists = true;
      try { await access(markerPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("plugin_author_marker_check_failed");
        exists = false;
      }
      expect(exists).toBe(false);
    }
    async function buildAutoSeat(): Promise<ExternalArtifact> {
      const directory = "packages/room-plugin-sdk/examples/auto-seat";
      const stripImports = (source: string) => source.replace(/^import .*;\r?\n/gm, "");
      const body = stripImports(await readFile(`${directory}/candidates.ts`, "utf8")).replace("export function nextCandidate", "function nextCandidate")
        + "\n" + stripImports(await readFile(`${directory}/entry.ts`, "utf8"));
      return build("auto-seat-scaffold", "1.0.0", ["seating.claimSelfOnEntry", "seating.cancelPendingOwnClaim", "status.set"], body, {});
    }
    async function buildExample(name: ExampleName) {
      const example = join(root, name);
      await cp(join(root, "node_modules/@vrata/room-plugin-sdk/examples", name), example, { recursive: true });
      // Install the example's own dependency; npm run alone also finds the parent's CLI.
      const archive = `vrata-room-plugin-sdk-${sdkVersion}.tgz`;
      await writeFile(join(example, archive), sdk);
      await installSdk(example, archive);
      const exampleCli = join(example, "node_modules/.bin/vrata-room-plugin");
      await access(exampleCli);
      await run("npm", ["run", "build"], false, example);
      const file = join(example, `${name === "local-trainer" ? "trainer" : name === "public-chart" ? "chart" : name}.vrata-plugin.json`);
      const summary = await run(exampleCli, ["validate", file], true, example) as CliSummary & { roomSha256: string | null; roomBytes: number | null };
      const bytes = await readFile(file);
      expect(summary.artifactSha256).toBe(sha256(bytes));
      if (name === "chess" || name === "machine") {
        expect(summary.roomSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(summary.roomBytes).toBeGreaterThan(0);
      } else {
        expect(summary.roomSha256).toBeNull();
        expect(summary.roomBytes).toBeNull();
      }
      const { id, version } = JSON.parse(await readFile(join(example, "manifest.json"), "utf8"));
      const ownerRules = name === "chess" || name === "vodohod"
        ? await readFile(join(example, name === "chess" ? "room.js" : "owner.js")) : undefined;
      if (name === "chess" || name === "machine") {
        const { roomSha256, clientSha256, ...manifest } = JSON.parse(bytes.toString()).manifest;
        manifest.version = "2.0.0";
        manifest.capabilities = manifest.capabilities.filter((req: { capability: string }) => req.capability !== "room.execute");
        const connection = name === "machine" ? "drive" : "rules";
        Object.assign(manifest.channels[0], { owner: "external", connection, protocolVersion: 2 });
        await writeFile(join(example, "external.json"), JSON.stringify(manifest));
        await run(exampleCli, ["pack", "--manifest", "external.json", "--client", "client.bundle.mjs", "--out", "external.vrata-plugin.json"], true, example);
        const external = await readFile(join(example, "external.vrata-plugin.json"));
        const packed = JSON.parse(external.toString()).manifest;
        expect(packed.clientSha256).toBe(clientSha256);
        expect(packed.roomSha256).toBeUndefined();
        expect(packed.channels[0]).toMatchObject({ owner: "external", connection, protocolVersion: 2 });
        if (name === "machine") {
          const { localPluginDescriptor } = createRequire(join(example, "package.json"))("@vrata/room-plugin-sdk");
          const readRoles = ["host", "member", "guest"];
          const digest = sha256(external);
          const policy = { roles: readRoles, policyFingerprint: digest, roomPolicyFingerprint: digest,
            scene: { version: digest, contentHash: digest },
            targets: ["shaft", "bearing"].map(id => ({ capability: "view.scene", hostResource: `node:${id}`, property: "clip" })),
            serverTargets: [{ catalogId: "anchor", protocolVersion: 2, targetFingerprint: digest, methods: ["GET", "POST"], recovery: true }] };
          const choice = { readRoles, assignments: { shaft: 0, bearing: 1, drive: 2 },
            channels: [{ name: "machine", readRoles, operationRoles: { mode: ["host", "member"] } }] };
          const descriptor = localPluginDescriptor(packed, policy, choice);
          expect(descriptor.resources).toMatchObject(policy.targets);
          expect(() => localPluginDescriptor(packed, policy, { ...choice, assignments: { ...choice.assignments, bearing: 0 } })).toThrow();
          policy.targets[0].property = "pose";
          expect(() => localPluginDescriptor(packed, policy, choice)).toThrow();
        }
        return { bytes, pluginId: id, version, ownerRules, external: { bytes: external, pluginId: id, version: manifest.version } };
      }
      return { bytes, pluginId: id, version, ownerRules };
    }
    return { build, buildAutoSeat, buildExample, close, assertNotExecuted };
  } catch {
    await close();
    throw new Error("plugin_author_external_project_setup_failed");
  }
}

// Browser-facing byte transport only: do not import/eval the downloaded entry or
// call the sandbox probe. Author UI (T08) and VM/broker execution are separate gates.
export async function browserContent(page: Page, path: string, token: string) {
  try {
    return await page.evaluate(async ({ path, token, marker }) => {
      const response = await fetch(path, { headers: { authorization: `Bearer ${token}` }, credentials: "omit", cache: "no-store" });
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");
      return { status: response.status, artifactSha256: digest, declaredSha256: response.headers.get("x-artifact-sha256"),
        nativeExecuted: Reflect.has(globalThis, marker) };
    }, { path, token, marker: nativeMarker });
  } catch { throw new Error("plugin_author_browser_content_transport_failed"); }
}
