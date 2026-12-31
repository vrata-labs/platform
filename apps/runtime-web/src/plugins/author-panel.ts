import { localPluginDescriptor, ROOM_PLUGIN_LIMITS, type RoomPluginV2Manifest, type RoomPluginCapability, type RoomPluginConfigField } from "@vrata/room-plugin-sdk";
import type { RoomPluginAuthorPackage } from "./author-http.js";
import { initialRoomPluginApproval, initialRoomPluginConfigForm, readRoomPluginConfigForm, roomPluginAuthorEntries,
  roomPluginPackageSelectable, roomPluginPackageUsable, ROOM_PLUGIN_CAPABILITY_LABELS, type RoomPluginAuthorEntry,
  type RoomPluginAuthorIntent } from "./author-model.js";
import type { RoomPluginAuthorState } from "./author-session.js";

/** basis is the binding state the draft was made from; any other write to this binding discards it. */
interface Draft {
  local?: { readRoles: string[]; assignments: Record<string, number>;
    channels?: { name: string; readRoles: string[]; operationRoles: Record<string, string[]> }[] };
  basis: string;
  packageId: string;
  approved: Set<RoomPluginCapability>;
  form: Record<string, string | boolean>;
}
type Elements = {
  root: HTMLElement; list: HTMLElement; message: HTMLElement;
  fileInput: HTMLInputElement; uploadButton: HTMLButtonElement;
};
let roomPluginAuthorPanelSequence = 0;

/** Text-only author view: package names, versions and config values are never parsed as HTML.
 * Form drafts survive refreshes until their selected version disappears. */
export function createRoomPluginAuthorPanel(input: Elements & {
  document: Document;
  upload(bytes: Uint8Array): Promise<void>;
  apply(intent: RoomPluginAuthorIntent): Promise<void>;
}) {
  const { document } = input;
  const instancePrefix = `room-plugin-author-${++roomPluginAuthorPanelSequence}`;
  const drafts = new Map<string, Draft>();
  let state: RoomPluginAuthorState | null = null, previous = "", reading = false;
  let local: RoomPluginAuthorState["message"] = null;

  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const writable = () => Boolean(state && state.phase === "ready" && !state.frozen && !state.busy && !reading);

  function basisOf(entry: RoomPluginAuthorEntry, { manifest }: RoomPluginAuthorPackage) {
    const policy = state?.library?.local;
    const room = manifest.schemaVersion === 2 && manifest.channels?.length;
    return JSON.stringify([entry.binding?.bindingRevision,
      policy && !room ? { ...policy, roomPolicyFingerprint: undefined } : policy]);
  }

  function draft(entry: RoomPluginAuthorEntry): Draft | null {
    const selectable = entry.versions.filter(roomPluginPackageSelectable);
    let current = drafts.get(entry.pluginId);
    // A concurrent write elsewhere must not be overwritten by values typed against the previous binding.
    const previous = selectable.find(value => value.packageId === current?.packageId);
    if (!previous || current?.basis !== basisOf(entry, previous)) current = undefined;
    if (!current) {
      const selected = selectable.find(value => value.packageId === entry.binding?.packageId)
        ?? selectable.find(roomPluginPackageUsable) ?? selectable[0];
      if (!selected) { drafts.delete(entry.pluginId); return null; }
      current = { basis: basisOf(entry, selected), packageId: selected.packageId, approved: new Set(initialRoomPluginApproval(entry, selected)),
        form: initialRoomPluginConfigForm(entry, selected.manifest.configSchema) };
      drafts.set(entry.pluginId, current);
    }
    return current;
  }
  function select(entry: RoomPluginAuthorEntry, value: RoomPluginAuthorPackage): void {
    const previousForm = drafts.get(entry.pluginId)?.form ?? {};
    const form = initialRoomPluginConfigForm(entry, value.manifest.configSchema);
    for (const key of Object.keys(form)) if (Object.hasOwn(previousForm, key) && typeof previousForm[key] === typeof form[key]) form[key] = previousForm[key];
    drafts.set(entry.pluginId, { basis: basisOf(entry, value), packageId: value.packageId, approved: new Set(initialRoomPluginApproval(entry, value)), form });
    paint(true);
  }

  function field(prefix: string, current: Draft, key: string, schema: RoomPluginConfigField): HTMLElement {
    const id = `${prefix}-config-${key}`;
    const wrapper = element("div", undefined, "room-plugin-author-field");
    const label = element("label", `${key}${schema.required ? " (required)" : ""}`); label.htmlFor = id;
    let control: HTMLInputElement | HTMLSelectElement;
    if (schema.type === "enum") {
      const choice = element("select"); choice.append(element("option", schema.required ? "Choose…" : "Not set"));
      (choice.firstChild as HTMLOptionElement).value = "";
      for (const value of schema.values) { const option = element("option", value); option.value = value; choice.append(option); }
      choice.value = String(current.form[key] ?? ""); control = choice;
    } else {
      const text = element("input");
      if (schema.type === "boolean") { text.type = "checkbox"; text.checked = current.form[key] === true; }
      else if (schema.type === "number") { text.type = "number"; text.min = String(schema.minimum); text.max = String(schema.maximum); text.step = "any"; text.value = String(current.form[key] ?? ""); }
      else { text.type = "text"; text.maxLength = schema.maxLength; text.value = String(current.form[key] ?? ""); }
      control = text;
    }
    control.id = id; control.dataset.configKey = key; control.disabled = !writable();
    control.addEventListener(schema.type === "boolean" || schema.type === "enum" ? "change" : "input", () => {
      current.form[key] = control instanceof HTMLInputElement && control.type === "checkbox" ? control.checked : control.value;
    });
    if (schema.type === "boolean") wrapper.append(control, label); else wrapper.append(label, control);
    return wrapper;
  }

  function button(text: string, action: string, intent: () => RoomPluginAuthorIntent, disabled = false): HTMLButtonElement {
    const node = element("button", text); node.type = "button"; node.dataset.action = action; node.disabled = disabled || !writable();
    node.addEventListener("click", () => { if (writable()) void input.apply(intent()); });
    return node;
  }

  function localPermissions(container: HTMLElement, entry: RoomPluginAuthorEntry, current: Draft, manifest: RoomPluginV2Manifest) {
    const policy = state?.library?.local;
    const channels = manifest.channels ?? [];
    const previous = entry.binding?.packageId === current.packageId ? entry.binding.descriptor : undefined;
    const connections = new Set(channels.flatMap(c => c.owner === "external" ? [c.connection] : []));
    if (channels.length && (!policy?.roomPolicyFingerprint || (connections.size && !policy.serverTargets?.length))) {
      container.append(element("p", "Cannot enable: shared channel support could not be verified."));
      if (previous?.channels?.length) container.append(element("p", "Saved permissions (read-only)"));
      for (const channel of channels) {
        const saved = previous?.channels?.find(c => c.name === channel.name);
        const matrix = element("fieldset");
        matrix.append(element("legend", `${channel.name} · owner: ${channel.owner}`));
        for (const operation of [undefined, ...channel.commands.map(command => command.name)]) {
          const granted = operation ? saved?.operationRoles[operation] : saved?.readRoles;
          const row = element("div", undefined, "room-plugin-author-capability");
          row.append(element("strong", operation ? `Send ${operation}` : "Read snapshot"));
          for (const role of new Set([...policy?.roles ?? [], ...granted ?? []])) {
            const label = element("label");
            const box = element("input"); box.type = "checkbox"; box.disabled = true;
            box.checked = granted?.includes(role) ?? false;
            label.append(box, document.createTextNode(role)); row.append(label);
          }
          matrix.append(row);
        }
        container.append(matrix);
      }
      return null;
    }
    container.append(element("p", connections.size ? "Owner: external service. Only the server connects to it."
      : channels.length ? "Owner: room. All participants share one instance."
      : "Owner: client. Each participant runs a separate copy."));
    if (!policy) {
      container.append(element("p", "This server has not enabled local plugins."));
      return null;
    }
    if (!current.local) {
      const assignments: Record<string, number> = {};
      // Resource names can be reused by an unrelated archive.
      if (previous?.sceneContentHash && previous.sceneContentHash === policy.scene?.contentHash) {
        for (const ref of previous.resources) {
          const index = policy.targets.findIndex(target => target.capability === ref.capability
            && target.hostResource === ref.hostResource && target.property === ref.property);
          if (index >= 0) assignments[ref.logicalName] = index;
        }
      }
      for (const ref of previous?.catalogRefs ?? []) {
        const index = [...policy.publicTargets ?? [], ...policy.serverTargets ?? []].findIndex(target =>
          target.catalogId === ref.catalogId && target.targetFingerprint === ref.targetFingerprint);
        if (index >= 0) assignments[ref.logicalName] = policy.targets.length + index;
      }
      current.local = { assignments, readRoles: policy.roles.filter(role => previous?.readRoles.includes(role)) };
      if (channels.length) current.local.channels = channels.map(({ name, commands }) => {
        const saved = previous?.channels?.find(c => c.name === name);
        return { name, readRoles: [...saved?.readRoles ?? []],
          operationRoles: Object.fromEntries(commands.map(command => [command.name, [...saved?.operationRoles[command.name] ?? []]])) };
      });
    }
    const choice = current.local;
    const consent = element("input"); consent.type = "checkbox"; consent.dataset.role = "approval";
    const summary = element("p");
    const update = () => {
      consent.checked = false;
      consent.disabled = true;
      if (choice.channels) choice.readRoles = policy.roles.filter(role => choice.channels!.some(c => c.readRoles.includes(role)));
      if (!choice.readRoles.length) { summary.textContent = "Select at least one role to run the plugin."; return; }
      try {
        const descriptor = localPluginDescriptor(manifest, policy, choice);
        if (descriptor.capabilities.includes("motion.stream.read") && !descriptor.resources.some(ref => ref.capability === "motion.bind")) {
          summary.textContent = "Cannot enable: assign a scene node to each motion stream.";
          return;
        }
        summary.textContent = `Granted: ${descriptor.capabilities.join(", ") || "none"}. Replacement modes: ${descriptor.fallbackModes.join(", ") || "none"}.`;
        consent.disabled = !writable();
      } catch { summary.textContent = "Cannot enable: check resources, requirements and snapshot access for each command role."; }
    };
    for (const name of connections) {
      const row = element("label", `Connection: ${name}`, "room-plugin-author-field");
      const select = element("select");
      select.dataset.connection = name;
      select.disabled = !writable();
      const empty = element("option", "Choose connection"); empty.value = ""; select.append(empty);
      policy.serverTargets?.forEach((target, index) => {
        if (!target.methods.includes("GET") || channels.some(c => c.owner === "external" && c.connection === name
          && c.protocolVersion !== target.protocolVersion)) return;
        const option = element("option", `${target.catalogId} · v${target.protocolVersion} · ${target.recovery ? "read/write" : "read only"} · ${target.targetFingerprint}`);
        option.value = String(policy.targets.length + (policy.publicTargets?.length ?? 0) + index);
        select.append(option);
      });
      select.value = Object.hasOwn(choice.assignments, name) ? String(choice.assignments[name]) : "";
      select.addEventListener("change", () => {
        if (!select.value) delete choice.assignments[name]; else choice.assignments[name] = Number(select.value);
        update();
      });
      row.append(select);
      container.append(row);
    }
    for (const req of manifest.capabilities ?? []) {
      const row = element("label", `${req.name}: ${req.capability} v${req.version} (${req.access}, ${req.required ? "required" : "optional"})`,
        "room-plugin-author-field");
      if (req.resource) row.append(document.createTextNode(`Suggested resource: ${req.resource}`));
      if (req.fallback) row.append(document.createTextNode(` · fallback: ${req.fallback.mode} ${req.fallback.capability ?? ""}`));
      if ([req.capability, req.fallback?.capability].some(id => id === "input.scene" || id === "view.scene" || id === "motion.bind" || id === "data.public.read")) {
        const select = element("select"); select.dataset.resource = req.name; select.disabled = !writable();
        const empty = element("option", "No resource"); empty.value = ""; select.append(empty);
        policy.targets.forEach((target, index) => {
          if (target.capability !== req.capability && target.capability !== req.fallback?.capability) return;
          const option = element("option", `${target.hostResource} · ${target.property ?? "pick"}`);
          option.value = String(index); select.append(option);
        });
        if (req.capability === "data.public.read" || req.fallback?.capability === "data.public.read") {
          policy.publicTargets?.forEach((target, index) => {
            const option = element("option", `${target.catalogId} · ${target.targetFingerprint}`);
            option.value = String(policy.targets.length + index); select.append(option);
          });
        }
        select.value = Object.hasOwn(choice.assignments, req.name) ? String(choice.assignments[req.name]) : "";
        select.addEventListener("change", () => {
          if (!select.value) delete choice.assignments[req.name]; else choice.assignments[req.name] = Number(select.value);
          update();
        });
        row.append(select);
      }
      container.append(row);
    }
    for (const channel of choice.channels ?? []) {
      const matrix = element("fieldset");
      matrix.append(element("legend", `${channel.name} · owner: ${channels.find(c => c.name === channel.name)?.owner}`));
      const row = (list: string[], operation?: string) => {
        const line = element("div", undefined, "room-plugin-author-capability");
        line.append(element("strong", operation ? `Send ${operation}` : "Read snapshot"));
        for (const role of policy.roles) {
          const label = element("label"), box = element("input");
          box.type = "checkbox"; box.checked = list.includes(role); box.disabled = !writable();
          box.dataset.channel = channel.name;
          if (operation) { box.dataset.command = operation; box.dataset.commandRole = role; }
          else box.dataset.readRole = role;
          box.addEventListener("change", () => {
            if (box.checked) list.push(role);
            else list.splice(list.indexOf(role), 1);
            update();
          });
          label.append(box, document.createTextNode(role)); line.append(label);
        }
        matrix.append(line);
      };
      row(channel.readRoles);
      for (const [operation, list] of Object.entries(channel.operationRoles)) row(list, operation);
      container.append(matrix);
    }
    if (!choice.channels) container.append(element("p", "Roles allowed to read and run this client"));
    if (!choice.channels) for (const role of policy.roles) {
      const row = element("label", undefined, "room-plugin-author-capability");
      const box = element("input"); box.type = "checkbox"; box.dataset.readRole = role;
      box.checked = choice.readRoles.includes(role); box.disabled = !writable();
      box.addEventListener("change", () => {
        choice.readRoles = box.checked ? [...choice.readRoles, role] : choice.readRoles.filter(item => item !== role);
        update();
      });
      row.append(box, document.createTextNode(role)); container.append(row);
    }
    if (policy.scene && container.querySelector("select")) {
      container.append(element("p", `Scene SHA-256: ${policy.scene.contentHash}`, "room-plugin-author-field"));
    }
    const label = element("label", undefined, "room-plugin-author-capability");
    label.append(consent, document.createTextNode(`Approve version ${manifest.version}, selected roles and resources`));
    container.append(summary, label); update();
    return consent;
  }

  function entryView(entry: RoomPluginAuthorEntry, index: number): HTMLElement {
    // Indexed ids: distinct plugin IDs never collide after character replacement.
    const prefix = `${instancePrefix}-${index}`;
    const article = element("article", undefined, "room-plugin-author-entry"); article.dataset.pluginId = entry.pluginId;
    article.append(element("h3", entry.displayName));
    const binding = entry.binding;
    article.append(element("p", `${entry.pluginId} · ${binding ? `${binding.enabled ? "Enabled" : "Disabled"}, version ${binding.version}` : "Not enabled in this room"}`,
      "audio-device-status room-plugin-author-state"));
    const current = draft(entry);
    if (!current) { article.append(element("p", "No stored version is ready yet.", "audio-device-status")); return article; }
    const selected = entry.versions.find(value => value.packageId === current.packageId)!;
    const versionId = `${prefix}-version`;
    const versionLabel = element("label", "Version"); versionLabel.htmlFor = versionId;
    const versions = element("select"); versions.id = versionId; versions.dataset.role = "version"; versions.disabled = !writable();
    for (const value of entry.versions) {
      const bound = value.packageId === binding?.packageId ? " · in use" : "";
      const option = element("option", `${value.version}${bound} · ${Math.max(1, Math.round(value.byteLength / 1024))} KiB · sha256 ${value.artifactSha256.slice(0, 12)}…`);
      if (value.state === "cleanup-pending") option.textContent += " · deletion pending";
      option.value = value.packageId; option.disabled = !roomPluginPackageSelectable(value); versions.append(option);
    }
    versions.value = current.packageId;
    versions.addEventListener("change", () => {
      const value = entry.versions.find(item => item.packageId === versions.value); if (value) select(entry, value);
    });
    article.append(versionLabel, versions);

    const sameVersion = binding?.packageId === selected.packageId;
    const channels = selected.manifest.schemaVersion === 2 ? selected.manifest.channels ?? [] : [];
    const sceneHash = binding?.descriptor?.sceneContentHash;
    const restartsRoomApplication = sameVersion && !binding.enabled && !!sceneHash
      && sceneHash === state?.library?.local?.scene?.contentHash
      && channels.length > 0 && channels.every(channel => channel.owner === "room");
    const permissions = element("fieldset", undefined, "room-plugin-author-permissions");
    permissions.append(element("legend", "Permissions requested by this exact version"));
    const consent = selected.manifest.schemaVersion === 2 ? localPermissions(permissions, entry, current, selected.manifest) : null;
    if (restartsRoomApplication) {
      permissions.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input:not([data-role='approval']), select").forEach(control => {
        control.disabled = true;
      });
      permissions.append(element("p", "Enabling with the saved settings starts a new instance with fresh state."));
    }
    const requested = selected.manifest.schemaVersion === 1 ? selected.manifest.requestedCapabilities : [];
    if (selected.manifest.schemaVersion === 1 && !requested.length) permissions.append(element("p", "No room permissions requested.", "audio-device-status"));
    for (const capability of requested) {
      const row = element("label", undefined, "room-plugin-author-capability");
      const box = element("input"); box.type = "checkbox"; box.dataset.capability = capability; box.checked = current.approved.has(capability); box.disabled = !writable();
      box.addEventListener("change", () => { if (box.checked) current.approved.add(capability); else current.approved.delete(capability); });
      row.append(box, document.createTextNode(` ${ROOM_PLUGIN_CAPABILITY_LABELS[capability]} (${capability})`));
      if (binding && !binding.approvedCapabilities.includes(capability)) row.append(element("strong", " New for this room"));
      permissions.append(row);
    }
    article.append(permissions);

    const schema = Object.entries(selected.manifest.configSchema).slice(0, ROOM_PLUGIN_LIMITS.configFields);
    if (schema.length) {
      const settings = element("fieldset", undefined, "room-plugin-author-settings"); settings.append(element("legend", "Settings"));
      settings.disabled = restartsRoomApplication;
      for (const [key, value] of schema) settings.append(field(prefix, current, key, value));
      article.append(settings);
    }

    const actions = element("div", undefined, "controls compact-controls");
    const needsRemoval = !!binding && !restartsRoomApplication && (!!binding.descriptor?.channels?.length || !!channels.length);
    if (needsRemoval) article.append(element("p", "To change this room application, disable and remove it first. Reinstalling starts with fresh state."));
    const enable = () => ({ type: "enable" as const, pluginId: entry.pluginId, packageId: selected.packageId, approved: [...current.approved],
      choice: current.local, confirmed: consent?.checked,
      config: restartsRoomApplication ? binding.config : readRoomPluginConfigForm(selected.manifest.configSchema, current.form) });
    actions.append(button(binding?.enabled ? sameVersion ? "Apply settings" : `Switch to version ${selected.version}` : `Enable version ${selected.version}`, "enable", enable,
      needsRemoval || !roomPluginPackageUsable(selected) || (selected.manifest.schemaVersion === 2 && !consent)));
    if (binding?.enabled) actions.append(button("Disable", "disable", () => ({ type: "disable", pluginId: entry.pluginId })));
    if (binding && !binding.enabled) actions.append(button("Remove from room", "unbind", () => ({ type: "unbind", pluginId: entry.pluginId })));
    if (!sameVersion) actions.append(button(`${selected.state === "cleanup-pending" ? "Retry deleting" : "Delete"} version ${selected.version}`, "delete",
      () => ({ type: "delete", packageId: selected.packageId })));
    article.append(actions);
    return article;
  }

  function paint(force = false): void {
    const current = state;
    if (!current) return;
    input.root.hidden = current.phase === "hidden";
    const message = local ?? current.message;
    input.message.textContent = message?.text ?? (current.phase === "loading" ? "Loading room behaviors…" : current.busy || reading ? "Saving…" : "");
    input.message.dataset.kind = message?.kind ?? "";
    input.root.setAttribute("aria-busy", String(Boolean(current.busy) || current.phase === "loading"));
    input.uploadButton.disabled = !writable() || !input.fileInput.files?.length;
    input.fileInput.disabled = !writable();
    const key = JSON.stringify([current.library, current.busy, current.frozen, current.phase, reading]);
    if (!force && key === previous) return;
    previous = key;
    const entries = current.library ? roomPluginAuthorEntries(current.library) : [];
    for (const id of [...drafts.keys()]) if (!entries.some(entry => entry.pluginId === id)) drafts.delete(id);
    input.list.replaceChildren(...(entries.length ? entries.map((entry, index) => entryView(entry, index))
      : current.phase === "ready" ? [element("p", "No packages uploaded to this room yet.", "audio-device-status")] : []));
  }

  input.fileInput.addEventListener("change", () => paint());
  input.uploadButton.addEventListener("click", () => {
    const file = input.fileInput.files?.[0];
    if (!file || !writable()) return;
    reading = true; paint(true);
    void (async () => {
      let bytes: Uint8Array | null = null;
      try { if (file.size <= ROOM_PLUGIN_LIMITS.artifactBytes) bytes = new Uint8Array(await file.arrayBuffer()); }
      catch { bytes = null; }
      finally { reading = false; }
      if (!bytes) {
        local = { kind: "error", text: file.size > ROOM_PLUGIN_LIMITS.artifactBytes ? "The package is larger than 1 MiB." : "The selected file could not be read." };
        paint(true); return;
      }
      await input.upload(bytes);
      input.fileInput.value = "";
      paint(true);
    })();
  });

  return {
    render(next: RoomPluginAuthorState): void { state = next; local = null; paint(); }
  };
}
