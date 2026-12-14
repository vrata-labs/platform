# Control Plane Permissions

## Identity Sources

Control-plane protected actions accept one of two identities:

- `x-vrata-admin-token: <CONTROL_PLANE_ADMIN_TOKEN>` for self-host/operator administration.
- `Authorization: Bearer <room-session-token>` for signed room-session actors issued by `POST /api/tokens/state`.

Missing identity returns `401`. Invalid tokens also return `401`. A valid identity without the required permission returns `403`.

Room-session host permissions require a trusted role source in the signed token. Tokens minted through dev-role query mode (`?role=host` / `requestedRole=host`) are valid runtime tokens but are not trusted for control-plane host-owned actions.

## Permission Matrix

| Permission | Endpoint group | Admin token | Host room session | Member | Guest |
| --- | --- | --- | --- | --- | --- |
| `tenant.write` | `POST/PATCH/DELETE /api/tenants` | yes | no | no | no |
| `room.create` | `POST /api/rooms` | yes | no | no | no |
| `room.update` | `PATCH /api/rooms/:roomId` | yes | no | no | no |
| `room.bind-scene-bundle` | `POST /api/rooms/:roomId/bind-scene-bundle` | yes | own room only | no | no |
| `room.delete` | `DELETE /api/rooms/:roomId` | yes | no | no | no |
| `asset.write` | `POST/PATCH/DELETE /api/assets` | yes | no | no | no |
| `scene-bundle.write` | scene-bundle create/version/status/current endpoints | yes | no | no | no |
| `xr-telemetry.read` | `GET /api/rooms/:roomId/xr-telemetry` | yes | own room only | no | no |
| `audit.read` | `GET /api/audit/control-plane` | yes | no | no | no |

Signed room-session roles are not operator identities. A signed room-session token with role `admin` is still denied for control-plane admin permissions unless the request uses the `CONTROL_PLANE_ADMIN_TOKEN` header.

The invite list, create and revoke endpoints (`GET/POST /api/rooms/:roomId/invites` and `POST /api/rooms/:roomId/invites/:inviteId/revoke`) declare `room.invite` and audit their authorization decisions. Room-scoped access uses a trusted identity in the target room; an invite link is returned on create, never in the invite list or revoke result. Expired and revoked invites cannot admit guests. Portal-managed rooms use [platform grants](../integration-api.md), not newly created standalone invites.

Waiting-room lists and decisions also require `room.invite` in the addressed room. A pending request does not authenticate a browser. Identity-v2 admission after approval still needs the original waiting proof and a valid invite for the same room and request. Rejection, a revoked or expired invite, and a lock applied before admission prevent entry. In v2, a conflicting second final decision returns `409 waiting_decision_finalized`.

## Portal-Managed Resources

On a deployment with `VRATA_PORTAL_MANAGED=true`, tenants and rooms created through the [integration API](../integration-api.md) belong to the portal service principal. The admin token, room sessions and anonymous endpoints cannot create, change or delete them: tenant writes for a managed tenant or a new `pt_` tenant id, room create or personal-room in a managed tenant, and room update/delete/disable/enable/bind-scene-bundle/invite-create for a managed room answer `403` with `reason: "managed_resource"`. Operators change access terms through the portal, not through the admin token.

The integration API uses its own identity: a short-lived EdDSA service assertion whose scopes name the allowed operations. It is not accepted by control-plane endpoints, and neither the admin token nor a room-session token is accepted by the integration API.

## Public Runtime Endpoints

Runtime boot/read endpoints stay public by design and must not mutate tenant or room state:

- `GET /health`, `GET /health/live`, `GET /health/ready`, `GET /metrics`
- runtime and control-plane static assets
- `GET /api/templates`
- `GET /api/assets`
- `GET /api/tenants`
- `GET /api/rooms`
- `GET /api/rooms/:roomId`
- `GET /api/rooms/:roomId/manifest`
- `GET /api/rooms/:roomId/prejoin-settings` (template settings of a room open to anonymous guests only; see `docs/api-contracts.md`)
- `GET /api/rooms/:roomId/spaces`
- `GET /api/rooms/:roomId/presence`
- `GET /api/rooms/:roomId/diagnostics`
- scene-bundle list/read endpoints

## Audit Log

Every protected control-plane authorization decision writes a structured audit event to stdout and to a bounded in-memory inspection log.

Audit entries include:

- `requestId`
- `action`
- `permission`
- `object.type` and optional `object.id`
- `result` (`allowed` or `denied`)
- `reason` for denied requests
- `actor` without raw tokens or secrets

Use `x-request-id` to correlate client requests with audit entries.
