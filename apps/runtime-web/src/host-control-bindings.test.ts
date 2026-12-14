import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { bindHostControls, type HostControlBindingsContext } from "./host-control-bindings.js";
import type { RuntimeSessionControlResponse } from "./index.js";
import { renderText } from "./i18n/i18n.js";
import { createHostControlsHarness, makeHostParticipant } from "./testing/host-controls-harness.js";

async function createBindingsHarness(t: TestContext, syncRoomStateRenewal = () => {}) {
  const h = createHostControlsHarness(t);
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const notifications: string[] = [];
  const focus: unknown[] = [];
  const button = () => Object.assign(new EventTarget(), { textContent: "", focus() { focus.push(this); } }) as unknown as HTMLButtonElement;
  const dialog = Object.assign(new EventTarget(), {
    open: false, ownerDocument: { querySelector: () => null },
    showModal() { this.open = true; }, close() { this.open = false; }
  }) as unknown as HTMLDialogElement;
  const cancelButton = button(), confirmButton = button(), initiator = button();
  const question = { textContent: "" } as HTMLElement;
  function service(name: string) {
    return async function (this: unknown, ...args: unknown[]): Promise<RuntimeSessionControlResponse> {
      assert.equal(this, undefined); calls.push({ name, args }); return { state: {} };
    };
  }
  await h.respond({ state: { hostParticipantId: "self" } });
  const bindings = bindHostControls({
    ...h.elements, apiBaseUrl: "https://example.invalid", roomId: "room", debugState: h.state.debugState,
    get roomStateAccessToken() { return h.state.roomStateAccessToken; },
    commandSnapshot: h.runtime.commandSnapshot, participantLabel: h.runtime.participantLabel,
    dialog, cancelButton, confirmButton, question,
    restoreFocus: target => focus.push(target), findAction: () => initiator,
    announceInvalidation: () => notifications.push("invalidated"),
    syncRoomStateRenewal,
    transferRoomOwner: service("owner"),
    async editRoomAdministrators(...args) {
      calls.push({ name: "administrator", args });
      return { roomAdministratorRevision: 2 };
    },
    async runHostControlAction(this: unknown, action, status) {
      assert.equal(this, undefined);
      await action();
      notifications.push(renderText(status));
    },
    runRoomSessionControlAction: service("session"), removeRoomParticipant: service("remove"),
    transferRoomHost: service("transfer"), grantRoomPresenter: service("grant"), revokeRoomPresenter: service("revoke")
  } satisfies HostControlBindingsContext);
  h.context.onAuthorityChanged = bindings.sync;
  const click = (control: EventTarget) => control.dispatchEvent(new Event("click"));
  return { ...h, calls, bindings, notifications, dialog, cancelButton, confirmButton, initiator, question, focus, click };
}

test("same-name targets and a rotated token preserve the confirmed ID, with focus initially on cancel", async t => {
  const h = await createBindingsHarness(t);
  h.realtime([makeHostParticipant("a", "Alex"), makeHostParticipant("b", "Alex")]);
  h.bindings.request("grant-presenter", "b", h.initiator);
  assert.match(h.question.textContent!, /Alex.*show documents/);
  assert.equal(h.focus.at(-1), h.cancelButton);
  assert.equal(h.calls.length, 0);
  h.state.latestRealtimeParticipants.reverse();
  h.state.roomStateAccessToken = "refreshed-token";
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, [{ name: "grant", args: ["https://example.invalid", "room", "refreshed-token", "b"] }]);
});

test("owner transfer requires the original authority revision and confirmation even after renewal", async t => {
  const h = await createBindingsHarness(t);
  h.state.activeIdentityProtocolVersion = 2;
  h.state.debugState.personalRoom = { roomType: "personal", isOwner: true, ownerParticipantId: "self" };
  h.realtime([makeHostParticipant("recipient")]);
  await h.respond({ state: {}, authorityRevision: 7, ownerParticipantId: "self" });
  h.bindings.request("transfer-owner", "recipient", h.initiator);
  assert.match(h.question.textContent!, /does not transfer the host role/);
  await h.respond({ state: {}, authorityRevision: 8, ownerParticipantId: "self" });
  h.click(h.confirmButton);
  assert.equal(h.calls.length, 0);
  h.bindings.request("transfer-owner", "recipient", h.initiator);
  h.state.roomStateAccessToken = "fresh-token";
  h.click(h.confirmButton);
  assert.deepEqual(h.calls, [{ name: "owner", args: ["https://example.invalid", "room", "fresh-token", "recipient", 8] }]);
});
