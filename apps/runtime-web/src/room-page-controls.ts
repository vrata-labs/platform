import type { RoomPageControlRequest, RoomPageControls, RoomPageGuestAccess } from "@vrata/shared-types";
import { t, type MessageKey, type RuntimeLocale } from "./i18n/i18n.js";

type Reply = { inviteLink: string; expiresAt: string } | null;
export interface RoomPageControlsClient {
  runControl(command: RoomPageControlRequest): Promise<Reply>;
  meeting: { href(managed: boolean): string } | { open(managed: boolean): void };
}

export function mountRoomPageControls(root: HTMLElement, client: RoomPageControlsClient, locale: () => RuntimeLocale,
  refresh: () => Promise<void>, errorStatus: (error: unknown) => number | null) {
  const doc = root.ownerDocument;
  const heading = doc.createElement("h2");
  heading.tabIndex = -1;
  const content = doc.createElement("div");
  const status = doc.createElement("p");
  status.setAttribute("role", "status");
  const secret = doc.createElement("label");
  const secretText = doc.createElement("span");
  const secretValue = doc.createElement("input");
  secretValue.readOnly = true;
  secret.append(secretText, secretValue);
  root.append(heading, status, secret, content);
  let state: RoomPageControls | null = null;
  let busy = false;
  let generation = 0;
  let message: MessageKey | null = null;
  let invite: Reply = null;
  let inviteAttempt: { key: string; id: string } | null = null;
  const label = (key: MessageKey) => t(key, {}, locale());
  const answer = (value: boolean) => label(value ? "roomControls.on" : "roomControls.off");
  const formatDate = (date: string) => new Date(date).toLocaleString(locale());

  function button(parent: HTMLElement, text: string, click: () => void) {
    const element = doc.createElement("button");
    element.type = "button";
    element.textContent = text;
    element.addEventListener("click", click);
    parent.append(element);
    return element;
  }

  function group(parent: HTMLElement, title: string) {
    const fieldset = doc.createElement("fieldset");
    const legend = doc.createElement("legend");
    legend.textContent = title;
    fieldset.append(legend);
    parent.append(fieldset);
    return fieldset;
  }

  function text(parent: HTMLElement, value: string) {
    const element = doc.createElement("p");
    element.textContent = value;
    parent.append(element);
  }

  function select(parent: HTMLElement, title: string, options: { value: string; text: string }[]) {
    const field = doc.createElement("label");
    field.textContent = title;
    const element = doc.createElement("select");
    for (const { value, text } of options) {
      const option = doc.createElement("option");
      option.value = value;
      option.textContent = text;
      element.append(option);
    }
    field.append(element);
    parent.append(field);
    return element;
  }

  function checkbox(parent: HTMLElement, title: string, checked: boolean) {
    const field = doc.createElement("label");
    const element = doc.createElement("input");
    element.type = "checkbox";
    element.checked = checked;
    field.append(element, ` ${title}`);
    parent.append(field);
    return element;
  }

  function renderStatus() {
    heading.textContent = label("roomControls.title");
    status.textContent = message ? label(message) : "";
    secret.hidden = !invite;
    secretValue.value = invite?.inviteLink ?? "";
    secretText.textContent = invite ? `${label("roomControls.inviteLink")} (${formatDate(invite.expiresAt)})` : "";
  }

  async function run(command: RoomPageControlRequest, confirm?: string) {
    if (busy || !state) return;
    if (confirm && !doc.defaultView?.confirm(`${label("roomControls.confirm")} ${confirm}`)) return;
    const request = ++generation;
    busy = true;
    invite = null;
    message = "pageAdmin.saving";
    renderStatus();
    content.querySelectorAll("fieldset").forEach(group => { group.disabled = true; });
    try {
      const reply = await client.runControl(command);
      if (request !== generation) return;
      invite = reply;
      if (command.type === "create-invite") inviteAttempt = null;
      message = reply ? "roomControls.inviteCreated" : "roomControls.saved";
    } catch (error) {
      if (request !== generation) return;
      const code = errorStatus(error);
      message = code === 409 ? "pageAdmin.conflict" : code === 403 ? "pageAdmin.policyChanged" : "pageAdmin.saveError";
    } finally {
      if (request === generation) {
        await refresh();
        if (request === generation) {
          busy = false;
          render();
          heading.focus();
        }
      }
    }
  }

  function renderSettings(view: RoomPageControls) {
    const settings = group(content, label("roomControls.settings"));
    const { template, admission, remoteBrowser, managed, flags } = view.settings;
    text(settings, `${label("roomControls.template")}: ${template.id} ${template.version} (${label("roomControls.source.template")})`);
    text(settings, `${label("pageAdmin.visibility")}: ${admission.visibility ?? "—"} (${label(`roomControls.source.${admission.source}`)})`);
    text(settings, `${label("roomControls.remoteBrowser")}: ${remoteBrowser.value} (${label(`roomControls.source.${remoteBrowser.source}`)})`);
    for (const item of flags) {
      const title = `${label(`roomControls.flag.${item.field}`)} (${label(`roomControls.source.${item.source}`)})`;
      const reason = item.restriction ? ` — ${label(`roomControls.reason.${item.restriction}`)}` : "";
      const input = checkbox(settings, `${title}${reason}`, item.value);
      input.disabled = !item.editable;
      input.addEventListener("change", () => void run({ type: "set-flag", field: item.field, value: input.checked, expectedRevision: view.revision }));
    }
    if (managed) {
      text(settings, `${label("roomControls.delivery")}: ${managed.status}, ${formatDate(managed.accessUntil)} (${label("roomControls.source.portal")})`);
      for (const policy of [managed.mediaModes, managed.features]) {
        if (policy) text(settings, `${label("roomControls.mediaPolicy")}: ${Object.entries(policy).map(([key, enabled]) => `${key}: ${answer(enabled)}`).join(", ")}`);
      }
      if (managed.guestAccess !== null) {
        const access = select(settings, label("roomControls.guestAccess"), (["owner", "invite", "public"] as const)
          .map(value => ({ value, text: label(`roomControls.guest.${value}`) })));
        access.value = managed.guestAccess;
        access.disabled = !view.capabilities.guestAccess;
        if (access.disabled) text(settings, label("roomControls.reason.portal-policy"));
        access.addEventListener("change", () => {
          const value = access.value as RoomPageGuestAccess;
          access.value = managed.guestAccess!;
          void run({ type: "guest-access", value, expectedRevision: managed.revision },
            value !== "public" ? label(`roomControls.guest.${value}`) : undefined);
        });
      }
    }
    if (template.settings) {
      const { layout, notes, audio, presentation } = template.settings;
      text(settings, `${label("roomControls.layout")}: ${layout} · ${label("roomControls.notes")}: ${answer(notes.enabled)} (${notes.defaultScope})`);
      text(settings, `${label("roomControls.templateAudio")}: ${answer(audio.enabled)} · ${label("roomControls.joinMuted")}: ${answer(audio.joinMutedByDefault)}`);
      text(settings, `${label("roomControls.templatePresentation")}: ${answer(presentation.enabled)}`);
    }
    for (const surface of template.surfaces) {
      text(settings, `${surface.label}: ${surface.allowedObjectTypes.join(", ")} (${label("roomControls.source.template")})`);
    }
  }

  function renderInvites(view: RoomPageControls) {
    if (!view.capabilities.localInvites && !view.capabilities.managedInvite) return;
    const groupElement = group(content, label("roomControls.invites"));
    const role = view.capabilities.localInvites ? select(groupElement, label("roomControls.inviteRole"), [
      { value: "guest", text: label("roomControls.guestRole") }, { value: "member", text: label("roomControls.memberRole") }
    ]) : null;
    const waitingRoom = view.capabilities.localInvites ? checkbox(groupElement, label("roomControls.waitBeforeJoin"), false) : null;
    if (role) role.dataset.draft = "invite-role";
    if (waitingRoom) waitingRoom.dataset.draft = "invite-waiting";
    button(groupElement, label("roomControls.createInvite"), () => {
      const selectedRole = role?.value === "member" ? "member" : "guest";
      const requiresWaiting = waitingRoom?.checked === true;
      const expectedRevision = view.capabilities.managedInvite ? view.settings.managed!.revision : undefined;
      const key = JSON.stringify([selectedRole, requiresWaiting, expectedRevision]);
      if (inviteAttempt?.key !== key) inviteAttempt = { key, id: doc.defaultView!.crypto.randomUUID() };
      void run({ type: "create-invite", requestId: inviteAttempt.id, role: selectedRole, waitingRoom: requiresWaiting, expectedRevision });
    });
    for (const invite of view.invites) {
      const title = `${invite.role} · ${formatDate(invite.expiresAt)}${invite.waitingRoomEnabled ? ` · ${label("roomControls.waiting")}` : ""}`;
      text(groupElement, title);
      button(groupElement, label("roomControls.revoke"), () => void run({ type: "revoke-invite", target: invite.inviteId }, title));
    }
    if (view.capabilities.localInvites) {
      const queue = group(content, label("roomControls.waiting"));
      if (!view.waiting.length) text(queue, label("roomControls.empty"));
      for (const item of view.waiting) {
        text(queue, item.displayName);
        button(queue, label("roomControls.approve"), () => void run({ type: "waiting-decision", target: item.requestId, decision: "approved" }));
        button(queue, label("roomControls.reject"), () => void run({ type: "waiting-decision", target: item.requestId, decision: "rejected" }, item.displayName));
      }
    }
  }

  function renderSession(view: RoomPageControls) {
    const session = group(content, label("roomControls.session"));
    if (view.capabilities.liveMeeting) {
      const { meeting } = client;
      if ("open" in meeting) {
        button(session, label("roomControls.liveTools"), () => meeting.open(view.settings.managed !== null));
      } else {
        const link = doc.createElement("a");
        link.href = meeting.href(view.settings.managed !== null);
        link.textContent = label("roomControls.liveTools");
        session.append(link);
      }
    }
    if (!view.session) {
      text(session, label("roomControls.sessionUnavailable"));
      return;
    }
    const { revision, locked, presenterParticipantId } = view.session;
    for (const action of view.capabilities.sessionActions) {
      const title = label(`roomControls.action.${action}`);
      if (action === "lock" || action === "unlock") {
        if ((action === "lock") === !locked) button(session, title, () => void run({ type: "session", action, expectedRevision: revision }));
      } else if (action === "end" || action === "revoke-presenter") {
        const target = action === "revoke-presenter" ? presenterParticipantId : undefined;
        if (action === "end" || target) button(session, title, () => void run({ type: "session", action,
          target: target ?? undefined, expectedRevision: revision }, title));
      }
    }
    if (!view.participants.length) {
      text(session, label("roomControls.empty"));
      return;
    }
    const participant = select(session, label("roomControls.participant"),
      [{ value: "", text: "—" }, ...view.participants.map(item => ({ value: item.participantId, text: item.displayName ?? item.participantId }))]);
    participant.dataset.draft = "session-target";
    for (const action of ["grant-presenter", "transfer-host", "transfer-owner", "remove"] as const) {
      if (!view.capabilities.sessionActions.includes(action)) continue;
      const title = label(`roomControls.action.${action}`);
      button(session, title, () => {
        if (participant.value) void run({ type: "session", action, target: participant.value, expectedRevision: revision },
          `${title}: ${participant.selectedOptions[0]?.textContent ?? ""}`);
      });
    }
  }

  function renderRoster(view: RoomPageControls) {
    if (!view.roster) return;
    const { items, revision } = view.roster;
    const roster = group(content, label("roomControls.roster"));
    const field = doc.createElement("label");
    field.textContent = label(view.settings.managed ? "roomControls.account" : "roomControls.participantId");
    const target = doc.createElement("input");
    target.maxLength = 128;
    target.dataset.draft = view.settings.managed ? "administrator-account" : "administrator-participant";
    field.append(target);
    roster.append(field);
    if (!view.settings.managed && view.participants.length) {
      const recent = select(roster, label("roomControls.participant"), [{ value: "", text: "—" },
        ...view.participants.map(item => ({ value: item.participantId, text: item.displayName ?? item.participantId }))]);
      recent.dataset.draft = "administrator-recent";
      recent.addEventListener("change", () => { target.value = recent.value; });
    }
    button(roster, label("roomControls.assign"), () => {
      if (target.value.trim()) void run({ type: "assign-administrator", target: target.value.trim(), expectedRevision: revision });
    });
    for (const item of items) {
      text(roster, item.label);
      button(roster, label("roomControls.revoke"), () => void run({ type: "revoke-administrator", target: item.assignmentId, expectedRevision: revision }, item.label));
    }
  }

  function render() {
    const focused = doc.activeElement;
    const drafts = state ? Array.from(content.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft]")) : [];
    renderStatus();
    root.hidden = !state;
    content.replaceChildren();
    if (!state) return;
    renderSettings(state);
    renderInvites(state);
    renderSession(state);
    renderRoster(state);
    for (const previous of drafts) {
      const current = content.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-draft="${previous.dataset.draft}"]`);
      if (!current) continue;
      if (current instanceof HTMLSelectElement) {
        if (Array.from(current.options).some(option => option.value === previous.value)) current.value = previous.value;
      } else if (previous instanceof HTMLInputElement) {
        if (current.type === "checkbox") current.checked = previous.checked;
        else {
          current.value = previous.value;
          current.setSelectionRange(previous.selectionStart, previous.selectionEnd, previous.selectionDirection ?? undefined);
        }
      }
      if (previous === focused && !busy) current.focus({ preventScroll: true });
    }
    if (busy) content.querySelectorAll("fieldset").forEach(group => { group.disabled = true; });
  }

  return {
    heading,
    setView(view: RoomPageControls | null) {
      if (!view) {
        generation++;
        busy = false;
        message = null;
        invite = null;
        inviteAttempt = null;
      } else if (JSON.stringify(view) === JSON.stringify(state)) return;
      state = view;
      render();
    },
    translate: render
  };
}
