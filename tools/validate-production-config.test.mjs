import assert from "node:assert/strict";
import test from "node:test";

import {
  formatProductionConfigIssues,
  validateProductionConfig
} from "./validate-production-config.mjs";

function validProductionEnv(overrides = {}) {
  return {
    VRATA_DEPLOYMENT_MODE: "production",
    VRATA_APP_DOMAIN: "app.vrata-prod.com",
    VRATA_STATE_DOMAIN: "state.vrata-prod.com",
    VRATA_LIVEKIT_DOMAIN: "livekit.vrata-prod.com",
    VRATA_STORAGE_DOMAIN: "storage.vrata-prod.com",
    LIVEKIT_NODE_IP: "93.184.216.34",
    VRATA_APP_BASE_URL: "https://app.vrata-prod.com",
    CONTROL_PLANE_PUBLIC_URL: "https://app.vrata-prod.com/control-plane",
    ROOM_STATE_PUBLIC_URL: "wss://state.vrata-prod.com",
    LIVEKIT_URL: "wss://livekit.vrata-prod.com",
    VRATA_LIVEKIT_TCP_PORT: "7881",
    VRATA_LIVEKIT_UDP_PORT: "7882",
    API_CORS_ORIGIN: "https://app.vrata-prod.com",
    LIVEKIT_API_KEY: "vrata_livekit_key_20260618",
    LIVEKIT_API_SECRET: "livekit_secret_0123456789abcdef0123456789abcdef",
    CONTROL_PLANE_ADMIN_TOKEN: "admin_token_0123456789abcdef0123456789abcdef",
    STATE_TOKEN_SECRET: "state_token_0123456789abcdef0123456789abcdef",
    VRATA_INTERNAL_SERVICE_TOKEN: "internal_token_0123456789abcdef0123456789abcdef",
    VRATA_IDENTITY_PROXY_TOKEN: "identity_proxy_0123456789abcdef0123456789abcdef",
    POSTGRES_DB: "vrata",
    POSTGRES_USER: "vrata",
    POSTGRES_PASSWORD: "postgres_password_0123456789abcdef",
    POSTGRES_URL: "postgres://vrata:postgres_password_0123456789abcdef@postgres:5432/vrata",
    MINIO_ROOT_USER: "vrata_minio_root",
    MINIO_ROOT_PASSWORD: "minio_password_0123456789abcdef",
    MINIO_BUCKET: "vrata-scene-bundles",
    MINIO_PUBLIC_BASE_URL: "https://storage.vrata-prod.com",
    MINIO_SCENE_PREFIX: "scenes/",
    SCENE_BUNDLE_PROVIDER: "minio-default",
    LIVEKIT_TURN_ENABLED: "false",
    VRATA_DEV_ROLE_QUERY: "false",
    REMOTE_BROWSER_ENABLED: "false",
    VRATA_ALLOW_EXPERIMENTAL_SERVICES: "false",
    ...overrides
  };
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

test("portal-managed production needs Ed25519 public integration keys and no ad-hoc rooms", () => {
  const publicKey = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" };
  const key = { kid: "portal-prod-2026-10", issuer: "portal:prod", scopes: ["createRoom", "getRoom"], publicKey };
  const managed = (overrides = {}) => validProductionEnv({ VRATA_PORTAL_MANAGED: "true", VRATA_INTEGRATION_KEYS: JSON.stringify([key]), ...overrides });
  assert.equal(validateProductionConfig(managed()).ok, true);
  assert.equal(validateProductionConfig(validProductionEnv({ VRATA_ADHOC_ROOMS: "true" })).ok, true);
  assert.deepEqual(issueCodes(validateProductionConfig(managed({ VRATA_ADHOC_ROOMS: "true" }))), ["adhoc_rooms_enabled"]);
  for (const value of [undefined, "", "{", "[]", JSON.stringify([{ ...key, issuer: "portal:qa" }]), JSON.stringify([{ ...key, publicKey: { ...publicKey, d: "private" } }]), JSON.stringify([{ ...key, scopes: [] }])]) {
    const result = validateProductionConfig(managed({ VRATA_INTEGRATION_KEYS: value }));
    assert.deepEqual(issueCodes(result), ["invalid_integration_keys"], String(value));
    assert(!formatProductionConfigIssues(result.issues).includes("private"));
  }
  assert.equal(validateProductionConfig(managed({ VRATA_DEMO_POLICIES: JSON.stringify([{ policyId: "qa-demo-v1" }]), LIVEKIT_API_URL: "http://livekit:7880" })).ok, true);
  for (const value of ["{", "{}", JSON.stringify([{ templates: [] }])]) {
    assert.deepEqual(issueCodes(validateProductionConfig(managed({ VRATA_DEMO_POLICIES: value }))), ["invalid_demo_policies"], value);
  }
  for (const value of ["livekit:7880", "ftp://livekit", "http://user:secret@livekit:7880"]) {
    const result = validateProductionConfig(managed({ LIVEKIT_API_URL: value }));
    assert.deepEqual(issueCodes(result), ["invalid_url"], value);
    assert(!formatProductionConfigIssues(result.issues).includes("secret"));
  }
});
