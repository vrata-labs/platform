import assert from "node:assert/strict";
import test from "node:test";

import {
  shouldShowGuestOnboarding} from "./guest-onboarding.js";

test("guest onboarding policy gates invite guests without explicit identity", () => {
  assert.equal(shouldShowGuestOnboarding({
    hasInviteToken: true,
    hasExplicitDisplayName: false,
    forced: false,
    disabled: false,
    avatarSandboxEnabled: false,
    botMode: "off"
  }), true);
  assert.equal(shouldShowGuestOnboarding({
    hasInviteToken: true,
    hasExplicitDisplayName: true,
    forced: false,
    disabled: false,
    avatarSandboxEnabled: false,
    botMode: "off"
  }), false);
  assert.equal(shouldShowGuestOnboarding({
    hasInviteToken: false,
    hasExplicitDisplayName: false,
    forced: true,
    disabled: false,
    avatarSandboxEnabled: false,
    botMode: "off"
  }), true);
});
