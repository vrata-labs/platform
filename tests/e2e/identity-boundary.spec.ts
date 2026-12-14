import { expect, test, type APIRequestContext } from "@playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { PDFDocument } from "pdf-lib";
import { startReferenceTemplateFixture } from "./reference-template-fixture";
import { signRoomSessionToken } from "../../packages/shared-types/src/session-token.js";

// Raising the floor is irreversible. This case owns an isolated schema and is
// intentionally never tagged for the shared staging database.
test.use({ trace: "off", screenshot: "off", video: "off", viewport: { width: 390, height: 844 } });

/** A real identity-v1 body (client-chosen participant ID and role, no bearer) is refused before any credential is issued. */
async function expectIdentityV1AdmissionRefused(request: APIRequestContext, origin: string, roomId: string) {
  const response = await request.post(`${origin}/api/tokens/state`, { data: {
    roomId, participantId: `identity-v1-${randomUUID()}`, requestedRole: "host", displayName: "Identity v1 client" } });
  expect(response.status()).toBe(426);
  // Exact body: no token, participant ID or identity credential.
  expect(await response.json()).toEqual({ error: "identity_required", reason: "identity_upgrade_required" });
}

test("real protocol activation stops a legacy client while a fresh tab joins with a stable server-issued identity", async ({ page, request, browser }) => {
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires an isolated PostgreSQL fixture");
  test.setTimeout(120_000);
  const fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, {
    stateTokenSecret: "isolated-v2-browser-activation-secret-32-bytes"
  });
  const requireApi = createRequire(resolve("apps/api/package.json"));
  const { Pool } = requireApi("pg");
  const pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL, options: `-c search_path=${fixture.schema},public` });
  let releaseWrite: (() => void) | undefined;
  const fresh = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    expect(fixture.schema).toMatch(/^template_e2e_[0-9a-f]{32}$/);
    const namespace = await pool.query("select current_schema() as name, 'room_identity_protocol_policy'::regclass::oid as policy");
    expect(namespace.rows[0].name).toBe(fixture.schema);
    const owner = await pool.query("select n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid=$1", [namespace.rows[0].policy]);
    expect(owner.rows[0].nspname).toBe(fixture.schema);
    const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
    const storage = new PostgresStorage(pool);
    const legacyAdmission = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.status() === 200);
    void legacyAdmission.catch(() => undefined);
    await page.goto(`${fixture.origin}/rooms/demo-room?role=host&onboard=0`);
    await expect(page.locator("#notes-editor")).toBeEnabled({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
    const legacyHostId = await page.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId) as string;
    const legacyRoom = await storage.getRoom("demo-room");
    await storage.updateRoom("demo-room", { sessionControl: { ...legacyRoom!.sessionControl, hostParticipantId: legacyHostId } });
    // A room material created before activation through the ordinary document upload with the legacy host session.
    const legacySession = await (await legacyAdmission).json() as { token: string };
    const pdf = await PDFDocument.create(); pdf.addPage([320, 180]);
    const pdfBytes = Buffer.from(await pdf.save());
    const uploaded = await request.post(`${fixture.origin}/api/rooms/demo-room/documents`, { headers: { authorization: `Bearer ${legacySession.token}` },
      multipart: { document: { name: "kept-across-identity-activation.pdf", mimeType: "application/pdf", buffer: pdfBytes } } });
    expect(uploaded.status()).toBe(201);
    const keptDocument = (await uploaded.json() as { document: { documentId: string; uploadedBy: string } }).document;
    expect(keptDocument.uploadedBy).toBe(legacyHostId);
    const before = await page.locator("#notes-editor").inputValue();
    const scope = await page.locator("#notes-scope-select").inputValue();
    let sent!: () => void;
    const started = new Promise<void>(done => { sent = done; });
    const held = new Promise<void>(done => { releaseWrite = done; });
    await page.route("**/api/rooms/demo-room/notes/*", async route => {
      if (route.request().method() !== "PUT") return route.continue();
      sent(); await held;
      await route.continue().catch(() => undefined);
    });
    const draft = "Draft retained across the real server protocol boundary";
    await openMeetingPanel(page, "notes");
    await page.locator("#notes-editor").fill(draft);
    await started;
    await storage.identityProtocol.raise(2);
    releaseWrite();
    await expect(page.locator("#session-upgrade-dialog")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(`#session-upgrade-draft-${scope}`)).toHaveValue(draft);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(false);
    const query = scope === "private" ? `?participantId=${encodeURIComponent(legacyHostId)}` : "";
    const persisted = await request.get(`${fixture.origin}/api/rooms/demo-room/notes/${scope}${query}`, { headers: { "x-vrata-admin-token": fixture.adminToken } });
    expect(persisted.status()).toBe(200);
    expect((await persisted.json()).note.content).toBe(before);
    await fixture.restartApi();
    await expectIdentityV1AdmissionRefused(request, fixture.origin, "demo-room");
    const untrustedId = `tab-${randomUUID()}`;
    // Everything the fresh tab sends, from before navigation until after its reload: URLs, headers, bodies and socket frames.
    const outgoing: string[] = [], roomStateParticipants: string[] = [], presenceParticipants: string[] = [];
    // headers() leaves out cookies; the browser reports the headers it actually sent, cookies and socket handshakes included.
    const network = await fresh.context().newCDPSession(fresh);
    network.on("Network.requestWillBeSentExtraInfo", event => outgoing.push(JSON.stringify(event.headers)));
    network.on("Network.webSocketWillSendHandshakeRequest", event => outgoing.push(JSON.stringify(event.request.headers)));
    await network.send("Network.enable");
    // Successful presence writes per document: a write of the page being reloaded never counts for the next one.
    let documentGeneration = 0;
    const presenceGeneration = new Map<object, number>(), presenceAccepted = new Map<number, number>();
    const acceptedPresence = () => presenceAccepted.get(documentGeneration) ?? 0;
    fresh.on("framenavigated", frame => { if (frame === fresh.mainFrame()) documentGeneration += 1; });
    fresh.on("request", item => {
      const body = item.postDataBuffer()?.toString("latin1") ?? "";
      outgoing.push(item.url(), JSON.stringify(item.headers()), body);
      const presence = /^\/api\/rooms\/[^/]+\/presence\/([^/]+)$/.exec(new URL(item.url()).pathname);
      if (presence && item.method() === "PUT") {
        presenceGeneration.set(item, documentGeneration);
        presenceParticipants.push(decodeURIComponent(presence[1]), (JSON.parse(body) as { participantId: string }).participantId);
      }
    });
    // "response", not "requestfinished": the runtime never reads the presence response body, so Chromium never finishes it.
    fresh.on("response", answer => {
      const generation = presenceGeneration.get(answer.request());
      if (generation !== undefined && answer.status() === 200) presenceAccepted.set(generation, (presenceAccepted.get(generation) ?? 0) + 1);
    });
    fresh.on("websocket", socket => {
      outgoing.push(socket.url());
      const participant = new URL(socket.url()).searchParams.get("participantId");
      if (participant !== null) roomStateParticipants.push(participant);
      socket.on("framesent", frame => outgoing.push(typeof frame.payload === "string" ? frame.payload : frame.payload.toString("latin1")));
    });
    await fresh.addInitScript(id => sessionStorage.setItem("vrata.participantId", id), untrustedId);
    const admission = fresh.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state");
    await fresh.goto(`${fixture.origin}/rooms/demo-room?onboard=0`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    const response = await admission;
    expect(response.status()).toBe(200);
    const joined = await response.json() as { participantId: string; identityCredential: string; role: string };
    expect(joined.participantId).not.toBe(untrustedId);
    expect(joined.role).toBe("guest");
    expect(joined.identityCredential).toMatch(/^ri2\./);
    await expect.poll(() => fresh.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
    await expect(fresh.locator("#session-upgrade-dialog")).toBeHidden();
    expect(await fresh.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId)).toBe(joined.participantId);
    await expect.poll(acceptedPresence, { timeout: 15_000 }).toBeGreaterThan(0);
    const generationBeforeReload = documentGeneration;
    const rejoin = fresh.waitForResponse(next => new URL(next.url()).pathname === "/api/tokens/state");
    await fresh.reload();
    expect((await rejoin).status()).toBe(200);
    expect((await (await rejoin).json() as { participantId: string }).participantId).toBe(joined.participantId);
    await expect.poll(() => fresh.evaluate(() => (window as any).__VRATA_DEBUG__?.roomStateConnected)).toBe(true);
    await expect.poll(() => documentGeneration > generationBeforeReload && acceptedPresence() > 0, { timeout: 15_000 }).toBe(true);
    // The planted local ID never leaves the tab; room-state and presence (path and body) carry only the issued one.
    expect(outgoing.filter(entry => entry.includes(untrustedId))).toEqual([]);
    expect((await fresh.context().cookies()).filter(cookie => `${cookie.name}=${cookie.value}`.includes(untrustedId))).toEqual([]);
    expect(roomStateParticipants.length).toBeGreaterThanOrEqual(2);
    expect([...new Set([...roomStateParticipants, ...presenceParticipants])]).toEqual([joined.participantId]);
    expect(await storage.identityProtocol.minimum()).toBe(2);
    const recovery = await request.post(`${fixture.origin}/api/rooms/demo-room/identity-recovery`, {
      headers: { "x-vrata-admin-token": fixture.adminToken }, data: { participantId: legacyHostId, role: "host" }
    });
    expect(recovery.status()).toBe(201);
    const proof = (await recovery.json() as { recoveryCredential: string }).recoveryCredential;
    await expect(page.locator("#room-recovery-panel")).toBeVisible();
    const recoveryPanel = page.locator("#room-recovery-panel");
    if (await recoveryPanel.getAttribute("open") === null) await recoveryPanel.locator("summary").click();
    await page.locator("#room-recovery-credential").fill(proof);
    // Recovery reloads the page, which discards response bodies; keep the sessions the real server issues from here on.
    const recoveredSessions: string[] = [];
    await page.route("**/api/tokens/state", async route => {
      const response = await route.fetch();
      if (response.status() === 200) recoveredSessions.push((await response.json() as { token: string }).token);
      await route.fulfill({ response });
    });
    const recovered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tokens/state" && response.status() === 200);
    await page.locator("#room-recovery-submit").click();
    await recovered;
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.participantId).catch(() => null)).toBe(legacyHostId);
    await expect.poll(() => page.evaluate(() => (window as any).__VRATA_DEBUG__?.access?.role).catch(() => null)).toBe("host");
    // Room materials survive activation: the recovered host still lists the document uploaded before the raise.
    expect(recoveredSessions.length).toBeGreaterThan(0);
    const library = await request.get(`${fixture.origin}/api/rooms/demo-room/documents`, { headers: { authorization: `Bearer ${recoveredSessions.at(-1)}` } });
    expect(library.status()).toBe(200);
    expect((await library.json() as { items: Array<{ documentId: string }> }).items.map(item => item.documentId)).toContain(keptDocument.documentId);
    const download = await request.get(`${fixture.origin}/api/rooms/demo-room/documents/${keptDocument.documentId}/download`,
      { headers: { authorization: `Bearer ${recoveredSessions.at(-1)}` } });
    expect(download.status()).toBe(200);
    expect(Buffer.compare(await download.body(), pdfBytes)).toBe(0);
  } finally {
    releaseWrite?.();
    await Promise.allSettled([page.goto("about:blank"), fresh.close()]);
    await pool.end();
    await fixture.close();
  }
});

test("isolated live v2 room-state socket rechecks role and revocation before privileged effects", async () => {
  test.skip(!process.env.VRATA_TEST_POSTGRES_URL, "Requires isolated PostgreSQL");
  test.setTimeout(120_000);
  const secret = "isolated-v2-websocket-session-secret-32-bytes";
  const fixture = await startReferenceTemplateFixture(process.env.VRATA_TEST_POSTGRES_URL!, { stateTokenSecret: secret });
  const requireApi = createRequire(resolve("apps/api/package.json"));
  const requireState = createRequire(resolve("apps/room-state/package.json"));
  const { Pool } = requireApi("pg");
  const { WebSocket: NativeWebSocket } = requireState("ws");
  const pool = new Pool({ connectionString: process.env.VRATA_TEST_POSTGRES_URL,
    options: `-c search_path=${fixture.schema},public` });
  const { PostgresStorage } = await import(pathToFileURL(resolve("apps/api/dist/storage.js")).href);
  const { createRoomIdentityService } = await import(pathToFileURL(resolve("apps/api/dist/identity/service.js")).href);
  const storage = new PostgresStorage(pool);
  let roomId: string | undefined;
  let socket: InstanceType<typeof NativeWebSocket> | undefined;
  try {
    expect(fixture.schema).toMatch(/^template_e2e_[0-9a-f]{32}$/);
    const bound = await pool.query("select current_schema() as name");
    expect(bound.rows[0].name).toBe(fixture.schema);
    await storage.identityProtocol.raise(2);
    const room = await storage.createRoom({ tenantId: "demo-tenant", templateId: "meeting-room-basic", name: "V2 socket authority" });
    roomId = room.roomId;
    const scope = { tenantId: room.tenantId, roomId };
    const invitation = await fetch(`${fixture.origin}/api/rooms/${roomId}/invites`, { method: "POST",
      headers: { "content-type": "application/json", "x-vrata-admin-token": fixture.adminToken },
      body: JSON.stringify({ role: "host", expiresInSeconds: 60 }) });
    expect(invitation.status).toBe(201);
    const inviteLink = (await invitation.json() as { inviteLink: string }).inviteLink;
    const rawInvite = new URL(inviteLink).searchParams.get("invite");
    expect(rawInvite).toBeTruthy();
    const inviteTokenHash = createHmac("sha256", secret).update(rawInvite!).digest("base64url");
    const service = createRoomIdentityService(storage.roomIdentities, secret, Date.now, { identityLifetimeSeconds: 86_400 });
    const host = await service.admit({ ...scope, displayName: "Host", inviteTokenHash });
    const next = await service.admit({ ...scope, displayName: "Member" });
    const { sessionToken } = await service.issueSession(host.credential, scope);
    const address = new URL(fixture.stateOrigin.replace(/^http/, "ws"));
    address.searchParams.set("roomId", roomId);
    address.searchParams.set("participantId", host.identity.participantId);
    address.searchParams.set("accessToken", sessionToken);
    const spoofedAddress = new URL(address);
    spoofedAddress.searchParams.set("participantId", next.identity.participantId);
    const spoofed = new NativeWebSocket(spoofedAddress);
    const [spoofCode] = await once(spoofed, "close");
    expect(spoofCode).toBe(1008);
    const legacyAddress = new URL(address);
    const now = Math.floor(Date.now() / 1000);
    legacyAddress.searchParams.set("accessToken", signRoomSessionToken({ ...scope,
      participantId: host.identity.participantId, displayName: "Legacy impersonator", role: "host", permissions: [],
      sessionId: randomUUID(), jti: randomUUID(), iat: now, exp: now + 900 }, secret));
    const legacy = new NativeWebSocket(legacyAddress);
    const [legacyCode] = await once(legacy, "close");
    expect(legacyCode).toBe(4406);
    socket = new NativeWebSocket(address);
    const messages: Array<{ type?: string; result?: { accepted?: boolean; role?: string } }> = [];
    socket.on("message", (raw: Buffer) => { messages.push(JSON.parse(String(raw))); });
    await once(socket, "open");
    await expect.poll(() => messages.some(value => value.type === "room_state")).toBe(true);
    socket.send(JSON.stringify({ type: "surface_create_object", probeOnly: true }));
    await expect.poll(() => messages.some(value => value.type === "surface_command_result" && value.result?.accepted === true)).toBe(true);
    await storage.roomIdentities.transition(scope, { actorType: "room-session", proof: host.identity, expiresAtSeconds: Math.floor(Date.now() / 1000) + 600 }, 1,
      { type: "transfer-host", targetParticipantId: next.identity.participantId });
    const inviteFrom = (bearer: string) => fetch(`${fixture.origin}/api/rooms/${roomId}/invites`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ role: "guest", expiresInSeconds: 60 })
    });
    expect((await inviteFrom(sessionToken)).status).toBe(403, "the former Host cannot issue a new v2 invitation");
    const successor = await service.issueSession(next.credential, scope);
    expect((await inviteFrom(successor.sessionToken)).status).toBe(201);
    socket.send(JSON.stringify({ type: "surface_create_object", probeOnly: true }));
    await expect.poll(() => messages.some(value => value.type === "access_denied" && value.result?.role === "member")).toBe(true);
    expect(socket.readyState).toBe(NativeWebSocket.OPEN);
    await storage.roomIdentities.revoke(scope, host.identity.identityId, 1);
    const closed = once(socket, "close");
    socket.send(JSON.stringify({ type: "surface_create_object", probeOnly: true }));
    const [code] = await closed;
    expect(code).toBe(1008);
    expect(messages.filter(value => value.type === "surface_command_result").length).toBe(1);
  } finally {
    socket?.close();
    if (roomId) await storage.deleteRoom(roomId);
    await pool.end();
    await fixture.close();
  }
});
