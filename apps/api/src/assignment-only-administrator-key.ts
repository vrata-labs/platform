import { createHmac } from "node:crypto";

/** Entry codes, identity credentials and sessions issued only by assignment
 * must fail closed on a platform version that cannot enforce revocation. */
export function assignmentOnlyAdministratorKey(secret: string): string {
  return createHmac("sha256", secret).update("vrata/managed-room-administrator/v1").digest("base64url");
}

/** Older APIs share the custom owner-issued entry key but cannot verify operator entries. */
export function operatorCustomAdministratorKey(secret: string): string {
  return createHmac("sha256", secret).update("vrata/operator-custom-room-administrator/v1").digest("base64url");
}
