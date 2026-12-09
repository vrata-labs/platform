import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";

import { Ajv2020 } from "ajv/dist/2020.js";
import { createRoomPluginArtifact } from "@vrata/room-plugin-sdk/artifact";
import { Pool } from "pg";

import { PostgresStorage } from "./storage.js";
import { startApiProcess, type ApiProcess } from "./testing/api-process.js";

const execFileAsync = promisify(execFile);
const postgresUrl = process.env.VRATA_TEST_POSTGRES_URL;
const adminToken = "room-pages-contract-admin";
const stateSecret = "room-pages-contract-state-secret-0123456789";
const tenantId = "demo-tenant";

type JsonObject = Record<string, any>;

interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

async function curl(baseUrl: string, path: string, options: {
  method?: string;
  token?: string;
  headers?: Record<string, string>;
  body?: unknown;
} = {}): Promise<HttpResponse> {
  const method = options.method ?? "GET";
  const binary = Buffer.isBuffer(options.body);
  const headers = {
    ...(options.body === undefined ? {} : { "content-type": binary ? "application/octet-stream" : "application/json" }),
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    ...options.headers
  };
  const args = [
    "--silent", "--show-error", "--include", "--noproxy", "*", "--max-time", "10",
    "--request", method,
    ...Object.entries(headers).flatMap(([name, value]) => ["--header", `${name}: ${value}`]),
    ...(options.body === undefined ? [] : ["--data-binary", binary ? (options.body as Buffer).toString("utf8") : JSON.stringify(options.body)]),
    `${baseUrl}${path}`
  ];
  const { stdout } = await execFileAsync("curl", args, { encoding: "utf8", maxBuffer: 1024 * 1024 });
  const separator = stdout.indexOf("\r\n\r\n");
  assert.notEqual(separator, -1, `curl returned no complete HTTP header block for ${method} ${path}`);
  const headerLines = stdout.slice(0, separator).split("\r\n");
  const statusMatch = headerLines[0]!.match(/^HTTP\/\S+ (\d{3})(?:\s|$)/);
  assert.ok(statusMatch, `curl returned an invalid status line for ${method} ${path}: ${headerLines[0]}`);
  const responseHeaders: Record<string, string> = {};
  for (const line of headerLines.slice(1)) {
    const colon = line.indexOf(":");
    assert.ok(colon > 0, `curl returned an invalid header for ${method} ${path}: ${line}`);
    responseHeaders[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(statusMatch[1]), headers: responseHeaders, text: stdout.slice(separator + 4) };
}

function dereference(document: JsonObject, value: JsonObject): JsonObject {
  let current = value;
  while (current.$ref !== undefined) {
    assert.equal(typeof current.$ref, "string");
    assert.ok(current.$ref.startsWith("#/"), `Only local OpenAPI references are supported: ${current.$ref}`);
    current = current.$ref.slice(2).split("/").reduce((parent: JsonObject, part: string) => {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      assert.ok(parent && Object.hasOwn(parent, key), `Unresolved OpenAPI reference: ${current.$ref}`);
      return parent[key];
    }, document);
  }
  return current;
}

function checkDocumentedBody(document: JsonObject, schemaInput: JsonObject, body: JsonObject, operationId: string): void {
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  const validate = ajv.compile({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    ...dereference(document, schemaInput),
    components: document.components
  });
  assert.ok(validate(body), `${operationId} response does not match OpenAPI: ${ajv.errorsText(validate.errors)}`);
}

function checkDocumentedResponse(document: JsonObject, response: HttpResponse,
  method: string, path: string, status: number): JsonObject | null {
  const operation = document.paths?.[path]?.[method.toLowerCase()];
  assert.equal(typeof operation?.operationId, "string", `Missing operationId for ${method} ${path}`);
  const declared = operation.responses?.[String(status)];
  assert.ok(declared, `${operation.operationId} does not document HTTP ${status}`);
  const resolvedResponse = dereference(document, declared);
  if (status === 204) {
    assert.equal(response.text, "", `${operation.operationId} returned a body with 204`);
    assert.equal(resolvedResponse.content?.["application/json"], undefined,
      `${operation.operationId} unexpectedly documents JSON for 204`);
    return null;
  }
  const declaredSchema = resolvedResponse.content?.["application/json"]?.schema;
  assert.ok(declaredSchema, `${operation.operationId} has no application/json response schema for ${status}`);
  const schema = dereference(document, declaredSchema);
  let body: JsonObject;
  try {
    body = JSON.parse(response.text) as JsonObject;
  } catch {
    assert.fail(`${operation.operationId} returned non-JSON body: ${response.text}`);
  }
  checkDocumentedBody(document, schema, body, operation.operationId);
  return body;
}

function checkDocumentedError(document: JsonObject, response: HttpResponse,
  method: string, path: string, status: number): void {
  const operation = document.paths[path]![method.toLowerCase()]!;
  const resolvedResponse = dereference(document, operation.responses[String(status)]);
  const schema = dereference(document, resolvedResponse.content["application/json"].schema);
  const body = checkDocumentedResponse(document, response, method, path, status)!;
  assert.equal(typeof body.error, "string");
  const errorSchema = dereference(document, schema.properties.error);
  if (Object.hasOwn(errorSchema, "const")) {
    assert.equal(body.error, errorSchema.const, `${operation.operationId} returned an undocumented error`);
  } else if (errorSchema.enum) {
    assert.ok(errorSchema.enum.includes(body.error), `${operation.operationId} returned an undocumented error`);
  } else {
    assert.equal(errorSchema.type, "string", `${operation.operationId} must declare const, enum or a generic error string`);
  }
}

test("room pages contract: documented HTTP DTOs, errors and key examples match a real identity-v2 API", {
  skip: postgresUrl ? false : "VRATA_TEST_POSTGRES_URL is not set; skipping room pages HTTP contract verification",
  timeout: 300_000
}, async t => {
  assert.ok(postgresUrl);
  const [openApiText, apiGuide] = await Promise.all([
    readFile(new URL("../../../docs/room-pages-v1.openapi.json", import.meta.url), "utf8"),
    readFile(new URL("../../../docs/room-pages-api.md", import.meta.url), "utf8")
  ]);
  const document = JSON.parse(openApiText) as JsonObject;
  const schema = `room_pages_contract_${randomUUID().replaceAll("-", "")}`;
  const connectionUrl = new URL(postgresUrl);
  connectionUrl.searchParams.set("options", `-c search_path=${schema},public`);
  const admin = new Pool({ connectionString: postgresUrl, connectionTimeoutMillis: 10_000 });
  const pool = new Pool({ connectionString: connectionUrl.toString(), connectionTimeoutMillis: 10_000 });
  let api: ApiProcess | undefined;
  t.after(async () => {
    if (api) await api.stop();
    await pool.end();
    try {
      await admin.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`create schema "${schema}"`);
  const storage = new PostgresStorage(pool);
  api = await startApiProcess({
    CONTROL_PLANE_ADMIN_TOKEN: adminToken,
    STATE_TOKEN_SECRET: stateSecret,
    RUNTIME_BASE_URL: "https://spaces.example.test",
    POSTGRES_URL: connectionUrl.toString(),
    VRATA_PORTAL_MANAGED: "false",
    VRATA_ADHOC_ROOMS: "true",
    ROOM_ACCESS_POLICY_ENABLED: "true",
    HOST_CONTROLS_ENABLED: "true",
    LIVEKIT_URL: ""
  });
  await storage.identityProtocol.raise(2);

  const roomId = `contract-${randomUUID()}`;
  const roomName = "Contract verification room";
  const adminHeaders = { "x-vrata-admin-token": adminToken };
  const created = await curl(api.baseUrl, "/api/rooms", {
    method: "POST", headers: adminHeaders,
    body: {
      roomId, tenantId, templateId: "meeting-room-basic", name: roomName,
      pageVisibility: "public", visibility: "public", guestAllowed: false
    }
  });
  assert.equal(created.status, 201, created.text);

  const publicPath = "/api/v1/rooms/{roomId}/page";
  const roomPath = `/api/v1/rooms/${roomId}`;
  const publicResponse = await curl(api.baseUrl, `${roomPath}/page`);
  assert.equal(publicResponse.status, 200, publicResponse.text);
  assert.equal(publicResponse.headers["cache-control"], "no-store");
  assert.equal(publicResponse.headers["x-robots-tag"], "noindex");
  assert.equal(publicResponse.headers["x-vrata-page-login"], "local");
  const publicCard = checkDocumentedResponse(document, publicResponse, "GET", publicPath, 200)!;
  assert.equal(publicCard.name, roomName);
  assert.equal(publicCard.joinUrl, `/rooms/${roomId}`);
  assert.equal(publicCard.description, "");
  assert.ok(Array.isArray(publicCard.images));

  const unknownResponse = await curl(api.baseUrl, `/api/v1/rooms/unknown-${randomUUID()}/page`);
  assert.equal(unknownResponse.status, 404, unknownResponse.text);
  assert.equal(unknownResponse.headers["cache-control"], "no-store");
  assert.equal(unknownResponse.headers["x-robots-tag"], "noindex");
  assert.equal(unknownResponse.headers["x-vrata-page-login"], "local");
  checkDocumentedError(document, unknownResponse, "GET", publicPath, 404);
  assert.equal(JSON.parse(unknownResponse.text).error, "room_not_found");

  const invitation = await curl(api.baseUrl, `/api/rooms/${roomId}/invites`, {
    method: "POST", headers: adminHeaders, body: { role: "member" }
  });
  assert.equal(invitation.status, 201, invitation.text);
  const inviteLink = JSON.parse(invitation.text).inviteLink as string;
  const inviteToken = new URL(inviteLink).searchParams.get("invite");
  assert.ok(inviteToken);
  const admission = await curl(api.baseUrl, "/api/tokens/state", {
    method: "POST",
    body: { roomId, identityProtocolVersion: 2, inviteToken, displayName: "Contract manager" }
  });
  assert.equal(admission.status, 200, admission.text);
  const admitted = JSON.parse(admission.text) as { participantId: string; identityCredential: string };
  assert.ok(admitted.participantId);
  assert.match(admitted.identityCredential, /^ri2\./);

  const ownerResponse = await curl(api.baseUrl, `/api/rooms/${roomId}/owner/assign-first`, {
    method: "POST", headers: adminHeaders, body: { participantId: admitted.participantId, expectedRevision: 0 }
  });
  assert.equal(ownerResponse.status, 201, ownerResponse.text);
  const owner = checkDocumentedResponse(document, ownerResponse, "POST", "/api/rooms/{roomId}/owner/assign-first", 201)!;
  assert.deepEqual(owner, { ownerParticipantId: admitted.participantId, revision: 1, changed: true });

  const sessionPath = "/api/v1/rooms/{roomId}/page-session";
  const sessionResponse = await curl(api.baseUrl, `${roomPath}/page-session`, {
    method: "POST", body: { identityCredential: admitted.identityCredential }
  });
  assert.equal(sessionResponse.status, 201, sessionResponse.text);
  assert.equal(sessionResponse.headers["cache-control"], "no-store");
  const session = checkDocumentedResponse(document, sessionResponse, "POST", sessionPath, 201)!;
  assert.match(session.token, /^rp1\./);
  assert.ok(Number.isFinite(Date.parse(session.expiresAt)));
  const pageToken = session.token as string;

  const settingsResponse = await curl(api.baseUrl, `${roomPath}/admin/page`, {
    method: "PATCH", token: pageToken, body: { expectedRevision: 1, showCount: true }
  });
  assert.equal(settingsResponse.status, 200, settingsResponse.text);
  const savedSettings = checkDocumentedResponse(document, settingsResponse, "PATCH", "/api/v1/rooms/{roomId}/admin/page", 200)!;
  assert.equal(savedSettings.showCount, true);
  assert.equal(savedSettings.visibility, "public");
  assert.equal(savedSettings.revision, 2);

  const keysPath = "/api/v1/rooms/{roomId}/admin/read-keys";
  const issueKey = async (scopes: string[]) => {
    const response = await curl(api!.baseUrl, `${roomPath}/admin/read-keys`, {
      method: "POST", token: pageToken, body: { scopes, expiresInSeconds: 3600 }
    });
    assert.equal(response.status, 201, response.text);
    assert.equal(response.headers["cache-control"], "no-store");
    const key = checkDocumentedResponse(document, response, "POST", keysPath, 201)!;
    assert.deepEqual(key.scopes, scopes);
    assert.match(key.id, /^[0-9a-f-]{36}$/);
    assert.match(key.token, /^rk1\.[A-Za-z0-9_-]{43}$/);
    assert.ok(Number.isFinite(Date.parse(key.expiresAt)));
    return key as { id: string; scopes: string[]; expiresAt: string; token: string };
  };
  const countKey = await issueKey(["count:read"]);
  const monitorKey = await issueKey(["monitor:read"]);
  assert.notEqual(countKey.id, monitorKey.id);

  const listedResponse = await curl(api.baseUrl, `${roomPath}/admin/read-keys`, { token: pageToken });
  assert.equal(listedResponse.status, 200, listedResponse.text);
  const listed = checkDocumentedResponse(document, listedResponse, "GET", keysPath, 200)!;
  assert.equal(listed.items.length, 2);
  for (const item of listed.items) {
    assert.ok([countKey.id, monitorKey.id].includes(item.id));
    assert.equal(Object.hasOwn(item, "token"), false);
    assert.equal(Object.hasOwn(item, "token_hash"), false);
  }

  const presencePath = "/api/v1/rooms/{roomId}/presence-summary";
  const presenceResponse = await curl(api.baseUrl, `${roomPath}/presence-summary`, { token: countKey.token });
  assert.equal(presenceResponse.status, 200, presenceResponse.text);
  assert.equal(presenceResponse.headers["cache-control"], "no-store");
  assert.equal(presenceResponse.headers["x-robots-tag"], "noindex");
  const presence = checkDocumentedResponse(document, presenceResponse, "GET", presencePath, 200)!;
  assert.ok(presence.state === "fresh" || presence.state === "unknown");
  assert.equal(Object.hasOwn(presence, "names"), false);
  assert.ok(presence.pollAfterMs > 0);
  if (presence.state === "fresh") {
    assert.equal(presence.count, 0);
    assert.ok(Number.isFinite(Date.parse(presence.measuredAt)));
    assert.ok(presence.freshForMs >= 0);
  }

  const monitorPath = "/api/v1/rooms/{roomId}/monitor";
  const monitorResponse = await curl(api.baseUrl, `${roomPath}/monitor`, { token: monitorKey.token });
  assert.equal(monitorResponse.status, 200, monitorResponse.text);
  assert.equal(monitorResponse.headers["cache-control"], "no-store");
  const monitor = checkDocumentedResponse(document, monitorResponse, "GET", monitorPath, 200)!;
  assert.equal(monitor.version, 1);
  assert.equal(monitor.roomId, roomId);
  assert.ok(Number.isFinite(Date.parse(monitor.checkedAt)));
  assert.equal(monitor.admission.source, "stored-policy");
  assert.deepEqual(monitor.configuration, { sceneVersion: null, enabledPluginCount: 0 });
  assert.deepEqual(monitor.presence, { state: "not-requested" });
  assert.equal(monitor.lastChange.operation, "page-settings");
  assert.equal(monitor.lastChange.result, "updated");

  const forbiddenResponse = await curl(api.baseUrl, `${roomPath}/monitor`, { token: countKey.token });
  assert.equal(forbiddenResponse.status, 403, forbiddenResponse.text);
  checkDocumentedError(document, forbiddenResponse, "GET", monitorPath, 403);
  assert.equal(JSON.parse(forbiddenResponse.text).error, "room_read_scope_forbidden");

  const rateKey = await issueKey(["monitor:read"]);
  const warmupResponse = await curl(api.baseUrl, `${roomPath}/monitor`, { token: rateKey.token });
  assert.equal(warmupResponse.status, 200, warmupResponse.text);
  checkDocumentedResponse(document, warmupResponse, "GET", monitorPath, 200);
  await pool.query("update room_read_keys set used=59 where key_id=$1", [rateKey.id]);
  const lastAllowedResponse = await curl(api.baseUrl, `${roomPath}/monitor`, { token: rateKey.token });
  assert.equal(lastAllowedResponse.status, 200, lastAllowedResponse.text);
  checkDocumentedResponse(document, lastAllowedResponse, "GET", monitorPath, 200);
  const limitedResponse = await curl(api.baseUrl, `${roomPath}/monitor`, { token: rateKey.token });
  assert.equal(limitedResponse.status, 429, limitedResponse.text);
  checkDocumentedError(document, limitedResponse, "GET", monitorPath, 429);
  assert.equal(JSON.parse(limitedResponse.text).error, "room_read_rate_limited");
  assert.ok(Number.isInteger(Number(limitedResponse.headers["retry-after"])) && Number(limitedResponse.headers["retry-after"]) >= 1);

  const revokePath = "/api/v1/rooms/{roomId}/admin/read-keys/{keyId}";
  for (let attempt = 0; attempt < 2; attempt++) {
    const revoked = await curl(api.baseUrl, `${roomPath}/admin/read-keys/${countKey.id}`, {
      method: "DELETE", token: pageToken
    });
    assert.equal(revoked.status, 204, revoked.text);
    assert.equal(revoked.headers["cache-control"], "no-store");
    checkDocumentedResponse(document, revoked, "DELETE", revokePath, 204);
  }
  const revokedRead = await curl(api.baseUrl, `${roomPath}/presence-summary`, { token: countKey.token });
  assert.equal(revokedRead.status, 401, revokedRead.text);
  assert.equal(revokedRead.headers["www-authenticate"], 'Bearer realm="room-read"');
  checkDocumentedError(document, revokedRead, "GET", presencePath, 401);
  assert.equal(JSON.parse(revokedRead.text).error, "room_read_unauthorized");

  const controlsPath = "/api/v1/rooms/{roomId}/admin/controls";
  const adminResponse = await curl(api.baseUrl, `${roomPath}/admin`, { token: pageToken });
  assert.equal(adminResponse.status, 200, adminResponse.text);
  const adminView = checkDocumentedResponse(document, adminResponse, "GET", "/api/v1/rooms/{roomId}/admin", 200)!;
  const guestControl = { type: "set-flag", field: "guestAllowed", value: true,
    expectedRevision: adminView.roomControls.revision };
  const invalidControl = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: pageToken, body: {}
  });
  assert.equal(invalidControl.status, 400, invalidControl.text);
  checkDocumentedError(document, invalidControl, "POST", controlsPath, 400);
  const foreignControl = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: pageToken, headers: { origin: "https://foreign.example" }, body: guestControl
  });
  assert.equal(foreignControl.status, 403, foreignControl.text);
  checkDocumentedError(document, foreignControl, "POST", controlsPath, 403);
  const hiddenControl = await curl(api.baseUrl, `/api/v1/rooms/${randomUUID()}/admin/controls`, {
    method: "POST", token: pageToken, body: guestControl
  });
  assert.equal(hiddenControl.status, 404, hiddenControl.text);
  checkDocumentedError(document, hiddenControl, "POST", controlsPath, 404);
  const appliedControl = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: pageToken, body: guestControl
  });
  assert.equal(appliedControl.status, 204, appliedControl.text);
  checkDocumentedResponse(document, appliedControl, "POST", controlsPath, 204);
  const staleControl = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: pageToken, body: guestControl
  });
  assert.equal(staleControl.status, 409, staleControl.text);
  checkDocumentedError(document, staleControl, "POST", controlsPath, 409);

  const pluginPackagesPath = "/api/v1/rooms/{roomId}/admin/plugins/packages";
  const pluginBindingsPath = "/api/v1/rooms/{roomId}/admin/plugins/bindings/{pluginId}";
  const pluginPackagePath = "/api/v1/rooms/{roomId}/admin/plugins/packages/{packageId}";
  const artifact = createRoomPluginArtifact({
    schemaVersion: 1, sdkApiVersion: 1, id: "contract-status", version: "1.0.0",
    displayName: "Contract status", requestedCapabilities: ["status.set"],
    configSchema: { label: { type: "string", required: false, minLength: 0, maxLength: 40 } }
  }, "export function init() { return context.sdk.status.set('contract'); }");
  const foreignUpload = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, {
    method: "POST", token: pageToken, headers: { origin: "https://foreign.example" }, body: Buffer.from(artifact.bytes)
  });
  assert.equal(foreignUpload.status, 403, foreignUpload.text);
  checkDocumentedError(document, foreignUpload, "POST", pluginPackagesPath, 403);
  const uploaded = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, {
    method: "POST", token: pageToken, body: Buffer.from(artifact.bytes)
  });
  assert.equal(uploaded.status, 201, uploaded.text);
  const uploadedBody = checkDocumentedResponse(document, uploaded, "POST", pluginPackagesPath, 201)!;
  const pkg = uploadedBody.package;
  assert.equal(pkg.pluginId, "contract-status");
  assert.equal(pkg.version, "1.0.0");
  const changedArtifact = createRoomPluginArtifact({
    schemaVersion: 1, sdkApiVersion: 1, id: "contract-status", version: "1.0.0",
    displayName: "Contract status", requestedCapabilities: ["status.set"], configSchema: {}
  }, "export function init() { return context.sdk.status.set('changed'); }");
  const versionConflict = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, {
    method: "POST", token: pageToken, body: Buffer.from(changedArtifact.bytes)
  });
  assert.equal(versionConflict.status, 409, versionConflict.text);
  checkDocumentedError(document, versionConflict, "POST", pluginPackagesPath, 409);

  const invalidBinding = await curl(api.baseUrl, `${roomPath}/admin/plugins/bindings/contract-status`, {
    method: "PUT", token: pageToken, body: {}
  });
  assert.equal(invalidBinding.status, 400, invalidBinding.text);
  checkDocumentedError(document, invalidBinding, "PUT", pluginBindingsPath, 400);
  const initialLibraryResponse = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, { token: pageToken });
  assert.equal(initialLibraryResponse.status, 200, initialLibraryResponse.text);
  const initialLibrary = checkDocumentedResponse(document, initialLibraryResponse, "GET", pluginPackagesPath, 200)!;
  const binding = { expectedRevision: initialLibrary.revision, packageId: pkg.packageId, version: pkg.version,
    artifactSha256: pkg.artifactSha256, enabled: true, config: { label: "Contract" }, approvedCapabilities: ["status.set"] };
  const bound = await curl(api.baseUrl, `${roomPath}/admin/plugins/bindings/contract-status`, {
    method: "PUT", token: pageToken, body: binding
  });
  assert.equal(bound.status, 200, bound.text);
  checkDocumentedResponse(document, bound, "PUT", pluginBindingsPath, 200);
  const libraryResponse = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, { token: pageToken });
  assert.equal(libraryResponse.status, 200, libraryResponse.text);
  const library = checkDocumentedResponse(document, libraryResponse, "GET", pluginPackagesPath, 200)!;
  assert.equal(library.packages.length, 1);
  assert.equal(library.bindings.length, 1);
  assert.equal(library.bindings[0].enabled, true);
  const boundPackageDelete = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages/${pkg.packageId}`, {
    method: "DELETE", token: pageToken
  });
  assert.equal(boundPackageDelete.status, 409, boundPackageDelete.text);
  checkDocumentedError(document, boundPackageDelete, "DELETE", pluginPackagePath, 409);
  const unbound = await curl(api.baseUrl, `${roomPath}/admin/plugins/bindings/contract-status`, {
    method: "DELETE", token: pageToken, body: { expectedRevision: library.revision }
  });
  assert.equal(unbound.status, 200, unbound.text);
  checkDocumentedResponse(document, unbound, "DELETE", pluginBindingsPath, 200);
  const packageDelete = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages/${pkg.packageId}`, {
    method: "DELETE", token: pageToken
  });
  assert.equal(packageDelete.status, 200, packageDelete.text);
  checkDocumentedResponse(document, packageDelete, "DELETE", pluginPackagePath, 200);
  const afterPlugin = await curl(api.baseUrl, `${roomPath}/monitor`, { token: pageToken });
  assert.equal(afterPlugin.status, 200, afterPlugin.text);
  const recordedPlugin = checkDocumentedResponse(document, afterPlugin, "GET", monitorPath, 200)!;
  assert.equal(recordedPlugin.lastChange.operation, "room-plugin");
  assert.equal(recordedPlugin.lastChange.result, "updated");
  const expectedActor = (await storage.roomIdentities.authority({ tenantId, roomId }))?.ownerIdentityId;
  assert.ok(expectedActor);
  const audit = api.logs().split("\n").filter(line => line.includes('"event":"room_page_plugin_changed"'))
    .map(line => JSON.parse(line)).filter(event => event.artifactSha256 === pkg.artifactSha256);
  assert.deepEqual(audit.map(({ action, result, roomId, actorId, version }) => ({ action, result, roomId, actorId, version })),
    ["upload", "save-binding", "delete-binding", "delete-package"].map((action, index) => ({
      action, result: ["recorded", "saved", "deleted", "deleted"][index], roomId, actorId: expectedActor, version: pkg.version
    })));
  const missingPackage = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages/${randomUUID()}`, {
    method: "DELETE", token: pageToken
  });
  assert.equal(missingPackage.status, 404, missingPackage.text);
  checkDocumentedError(document, missingPackage, "DELETE", pluginPackagePath, 404);

  const invalidPlugins = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, { token: "rp1.invalid" });
  assert.equal(invalidPlugins.status, 401, invalidPlugins.text);
  checkDocumentedError(document, invalidPlugins, "GET", pluginPackagesPath, 401);
  const invalidControlToken = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: "rp1.invalid", body: guestControl
  });
  assert.equal(invalidControlToken.status, 404, invalidControlToken.text);
  checkDocumentedError(document, invalidControlToken, "POST", controlsPath, 404);

  const examples = [...apiGuide.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(match => match[1]!);
  const keyExample = examples.find(example => example.includes("COUNT_KEY_JSON") && example.includes("MONITOR_KEY_JSON"));
  assert.ok(keyExample, "The API guide must contain the room read key example block");
  const { stdout: exampleOutput } = await execFileAsync(
    "bash", ["-eu", "-o", "pipefail", "-c", keyExample.replaceAll("https://space.example", api.baseUrl)], {
      encoding: "utf8",
      timeout: 45_000,
      env: { PATH: process.env.PATH, NO_PROXY: "*", PAGE_TOKEN: pageToken, ROOM_ID: roomId }
    }
  );
  // Consecutive curl responses can meet immediately after a JSON body without a newline.
  const exampleStatuses = [...exampleOutput.matchAll(/HTTP\/\d(?:\.\d)? (\d{3})[^\r\n]*\r\n/g)].map(match => Number(match[1]));
  assert.deepEqual(exampleStatuses, [200, 200, 403, 200, 204, 204, 401], "API guide room read key statuses");
  const exampleErrors = [...exampleOutput.matchAll(/"error"\s*:\s*"([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(exampleErrors, ["room_read_scope_forbidden", "room_read_unauthorized"], "API guide room read key errors");

  const logout = await curl(api.baseUrl, `${roomPath}/page-session`, { method: "DELETE", token: pageToken });
  assert.equal(logout.status, 204, logout.text);
  checkDocumentedResponse(document, logout, "DELETE", sessionPath, 204);
  const expiredPlugins = await curl(api.baseUrl, `${roomPath}/admin/plugins/packages`, { token: pageToken });
  assert.equal(expiredPlugins.status, 401, expiredPlugins.text);
  checkDocumentedError(document, expiredPlugins, "GET", pluginPackagesPath, 401);
  const expiredControl = await curl(api.baseUrl, `${roomPath}/admin/controls`, {
    method: "POST", token: pageToken, body: guestControl
  });
  assert.equal(expiredControl.status, 404, expiredControl.text);
  checkDocumentedError(document, expiredControl, "POST", controlsPath, 404);
});
