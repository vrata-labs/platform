import {
  assignFirstRoomOwner,
  createSceneBundleVersion,
  bindRoomSceneBundle,
  createTenant,
  createControlPlanePageState,
  createRoom,
  createRoomUrl,
  createRoomInvite,
  controlPlaneIdentityFloor,
  decideWaitingRoomRequest,
  deleteAsset,
  deleteTenant,
  deleteRoom,
  fetchRoomDiagnostics,
  fetchControlPlaneSession,
  fetchRoomManifest,
  fetchRoomMetadata,
  fetchTemplates,
  listAssets,
  listRoomInvites,
  listSceneBundleVersions,
  listSceneBundles,
  listWaitingRoomRequests,
  setCurrentSceneBundleVersion,
  listRooms,
  listTenants,
  updateSceneBundleVersionStatus,
  updateAsset,
  updateTenant,
  updateRoom,
  uploadAsset,
  uploadSceneBundleZip,
  revokeRoomInvite,
  type RoomInviteRecord,
  type RoomRecord,
  setRoomDisabled
} from "./index.js";
import { mergeConfirmedInviteCreate, mergeKnownInviteLinks, withoutUnusableInviteLinks } from "./invite-list.js";
import { displayOwnerParticipantId, personalOwnerHandoffHint, personalRoomInviteFields, renderTemplateCards, templateCreationFields, templateDefaultsSummary } from "./template-picker.js";

function mustElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`control_plane_dom_missing:${selector}`);
  }
  return element;
}

const apiBaseUrl = window.location.origin;
const state = createControlPlanePageState();
const storedAdminToken = localStorage.getItem("vrata.controlPlaneAdminToken") ?? "";

const form = mustElement<HTMLFormElement>("#room-form");
const assetForm = mustElement<HTMLFormElement>("#asset-form");
const tenantForm = mustElement<HTMLFormElement>("#tenant-form");
const createRoomButton = mustElement<HTMLButtonElement>("#create-room");
const pageVisibilityField = mustElement<HTMLLabelElement>("#page-visibility-field");
const pageVisibilitySelect = mustElement<HTMLSelectElement>("#page-visibility-select");
const pageVisibilityHint = mustElement<HTMLElement>("#page-visibility-hint");
let draftPageVisibility = "public";
const adminTokenInput = mustElement<HTMLInputElement>("#admin-token-input");
const applyAdminTokenButton = mustElement<HTMLButtonElement>("#apply-admin-token");
const dashboardAuthStatus = mustElement<HTMLDivElement>("#dashboard-auth-status");
const dashboardContent = mustElement<HTMLElement>("#dashboard-content");
const tenantSelect = mustElement<HTMLSelectElement>("#tenant-select");
const tenantNameInput = mustElement<HTMLInputElement>("#tenant-name-input");
const createTenantButton = mustElement<HTMLButtonElement>("#create-tenant");
const updateTenantButton = mustElement<HTMLButtonElement>("#update-tenant");
const deleteTenantButton = mustElement<HTMLButtonElement>("#delete-tenant");
const roomNameInput = mustElement<HTMLInputElement>("#room-name-input");
const assetKindInput = mustElement<HTMLInputElement>("#asset-kind-input");
const assetUrlInput = mustElement<HTMLInputElement>("#asset-url-input");
const assetProcessedUrlInput = mustElement<HTMLInputElement>("#asset-processed-url-input");
const assetStatusSelect = mustElement<HTMLSelectElement>("#asset-status-select");
const createAssetButton = mustElement<HTMLButtonElement>("#create-asset");
const updateAssetButton = mustElement<HTMLButtonElement>("#update-asset");
const deleteAssetButton = mustElement<HTMLButtonElement>("#delete-asset");
const templateSelect = mustElement<HTMLSelectElement>("#template-select");
const templateGallery = mustElement<HTMLFieldSetElement>("#template-gallery");
const templateCards = mustElement<HTMLDivElement>("#template-cards");
const templateSummary = mustElement<HTMLDivElement>("#template-summary");
const roomOwnerField = mustElement<HTMLLabelElement>("#room-owner-field");
const roomOwnerInput = mustElement<HTMLInputElement>("#room-owner-input");
const standardOwnerForm = mustElement<HTMLFormElement>("#standard-owner-form");
const standardOwnerInput = mustElement<HTMLInputElement>("#standard-owner-input");
const createOwnerInviteButton = mustElement<HTMLButtonElement>("#create-owner-invite");
const newRoomButton = mustElement<HTMLButtonElement>("#new-room");
const roomSlugInput = mustElement<HTMLInputElement>("#room-slug-input");
const roomValidationMessage = mustElement<HTMLDivElement>("#room-validation-message");
const assetSelect = mustElement<HTMLSelectElement>("#asset-select");
const sceneBundleSelect = mustElement<HTMLSelectElement>("#scene-bundle-select");
const sceneBundleVersionSelect = mustElement<HTMLSelectElement>("#scene-bundle-version-select");
const sceneBundleForm = mustElement<HTMLFormElement>("#scene-bundle-form");
const createSceneBundleVersionButton = mustElement<HTMLButtonElement>("#create-scene-bundle-version");
const sceneBundleIdInput = mustElement<HTMLInputElement>("#scene-bundle-id-input");
const sceneBundleVersionInput = mustElement<HTMLInputElement>("#scene-bundle-version-input");
const sceneBundleStorageKeyInput = mustElement<HTMLInputElement>("#scene-bundle-storage-key-input");
const sceneBundleFileInput = mustElement<HTMLInputElement>("#scene-bundle-file-input");
const primaryColorInput = mustElement<HTMLInputElement>("#primary-color-input");
const accentColorInput = mustElement<HTMLInputElement>("#accent-color-input");
const featureVoiceInput = mustElement<HTMLInputElement>("#feature-voice-input");
const featureSpatialInput = mustElement<HTMLInputElement>("#feature-spatial-input");
const featureShareInput = mustElement<HTMLInputElement>("#feature-share-input");
const roomVisibilitySelect = mustElement<HTMLSelectElement>("#room-visibility-select");
const guestAccessInput = mustElement<HTMLInputElement>("#guest-access-input");
const inviteTtlInput = mustElement<HTMLInputElement>("#invite-ttl-input");
const inviteWaitingRoomInput = mustElement<HTMLInputElement>("#invite-waiting-room-input");
const createInviteButton = mustElement<HTMLButtonElement>("#create-invite");
const inviteSelect = mustElement<HTMLSelectElement>("#invite-select");
const revokeInviteButton = mustElement<HTMLButtonElement>("#revoke-invite");
const inviteLink = mustElement<HTMLAnchorElement>("#invite-link");
const waitingRoomList = mustElement<HTMLUListElement>("#waiting-room-list");
const avatarEnabledInput = mustElement<HTMLInputElement>("#avatar-enabled-input");
const avatarCatalogUrlInput = mustElement<HTMLInputElement>("#avatar-catalog-url-input");
const avatarQualitySelect = mustElement<HTMLSelectElement>("#avatar-quality-select");
const avatarFallbackInput = mustElement<HTMLInputElement>("#avatar-fallback-input");
const avatarSeatsInput = mustElement<HTMLInputElement>("#avatar-seats-input");
const updateRoomButton = mustElement<HTMLButtonElement>("#update-room");
const disableRoomButton = mustElement<HTMLButtonElement>("#disable-room");
const enableRoomButton = mustElement<HTMLButtonElement>("#enable-room");
const deleteRoomButton = mustElement<HTMLButtonElement>("#delete-room");
const publishStatus = mustElement<HTMLDivElement>("#publish-status");
const roomLink = mustElement<HTMLAnchorElement>("#room-link");
const roomPreview = mustElement<HTMLPreElement>("#room-preview");
const copyRoomLinkButton = mustElement<HTMLButtonElement>("#copy-room-link");
const refreshRoomDetailButton = mustElement<HTMLButtonElement>("#refresh-room-detail");
const bindSceneBundleButton = mustElement<HTMLButtonElement>("#bind-scene-bundle");
const setCurrentSceneBundleButton = mustElement<HTMLButtonElement>("#set-current-scene-bundle");
const markSceneBundleObsoleteButton = mustElement<HTMLButtonElement>("#mark-scene-bundle-obsolete");
const templateDetail = mustElement<HTMLPreElement>("#template-detail");
const roomFilterTenant = mustElement<HTMLSelectElement>("#room-filter-tenant");
const roomsList = mustElement<HTMLUListElement>("#rooms-list");
const roomDetail = mustElement<HTMLPreElement>("#room-detail");
const tenantsList = mustElement<HTMLUListElement>("#tenants-list");
const assetsList = mustElement<HTMLUListElement>("#assets-list");
const sceneBundlesList = mustElement<HTMLUListElement>("#scene-bundles-list");
let selectedRoomPoll: number | undefined;
let roomSlugTouched = false;
let authVerificationSeq = 0;
let templateDefaultsDirty = false;
let roomSelectionGeneration = 0;
let inviteListRevision = 0;
let inviteReadSequence = 0;
let appliedInviteReadSequence = 0;
let roomMetadataReadSequence = 0;
let appliedRoomMetadataReadSequence = 0;
let selectedInviteId: string | undefined;
let initializedForm: { generation: number; roomId: string } | undefined;
let ownerAssignmentInFlight = false;

function identityFloor(): 1 | 2 {
  return controlPlaneIdentityFloor(state.controlPlaneSession);
}

function renderTemplateOptions(): void {
  templateSelect.replaceChildren(...state.templates.map(template => {
    const option = document.createElement("option"); option.value = template.templateId;
    option.textContent = `${template.label}${template.currentVersion ? ` v${template.currentVersion}` : ""}`;
    return option;
  }));
  renderTemplateCards(templateCards, state.templates, id => {
    templateSelect.value = id;
    templateSelect.dispatchEvent(new Event("change"));
  });
}

function applySelectedTemplateDefaults(): void {
  const defaults = state.selectedTemplate?.defaults;
  if (!defaults) return;
  primaryColorInput.value = defaults.theme.primaryColor;
  accentColorInput.value = defaults.theme.accentColor;
  featureVoiceInput.checked = defaults.features.voice;
  featureSpatialInput.checked = defaults.features.spatialAudio;
  featureShareInput.checked = defaults.features.screenShare;
  roomVisibilitySelect.value = defaults.visibility;
  guestAccessInput.checked = defaults.guestAllowed;
  avatarEnabledInput.checked = defaults.avatarConfig.avatarsEnabled;
  avatarCatalogUrlInput.value = defaults.avatarConfig.avatarCatalogUrl;
  avatarQualitySelect.value = defaults.avatarConfig.avatarQualityProfile;
  avatarFallbackInput.checked = defaults.avatarConfig.avatarFallbackCapsulesEnabled;
  avatarSeatsInput.checked = defaults.avatarConfig.avatarSeatsEnabled;
  sceneBundleSelect.value = "";
  state.selectedSceneBundle = undefined;
  state.sceneBundleVersions = [];
  sceneBundleVersionSelect.replaceChildren();
  templateDefaultsDirty = false;
}

function syncTemplateForm(): void {
  const reference = Boolean(state.selectedTemplate?.defaults);
  const personal = state.selectedRoom ? state.selectedRoom.roomType === "personal" : state.selectedTemplate?.defaults?.roomType === "personal";
  const v2PersonalDraft = Boolean(personal && !state.selectedRoom && identityFloor() === 2);
  const unownedPersonal = v2PersonalDraft || Boolean(personal && state.selectedRoom && displayOwnerParticipantId(state.selectedRoom) == null);
  // Normal selection hydrates saved fields asynchronously; keep edits out of that
  // window. preserveDraft polls never reset an already initialized generation.
  const hydrating = Boolean(state.selectedRoom) && !selectedRoomFormReady();
  templateGallery.hidden = Boolean(state.selectedRoom) || !state.templates.some(template => template.defaults);
  templateGallery.disabled = Boolean(state.selectedRoom);
  templateSelect.disabled = Boolean(state.selectedRoom);
  createRoomButton.disabled = Boolean(state.selectedRoom) || !state.selectedTemplate;
  const privatePageRequired = personal || roomVisibilitySelect.value === "private";
  pageVisibilityField.hidden = Boolean(state.selectedRoom);
  pageVisibilitySelect.disabled = Boolean(state.selectedRoom) || privatePageRequired;
  pageVisibilitySelect.value = privatePageRequired ? "authenticated" : draftPageVisibility;
  pageVisibilityHint.textContent = privatePageRequired
    ? "This room requires sign-in to view its page."
    : "The page audience does not change who can enter the room.";
  createRoomButton.textContent = pageVisibilitySelect.value === "public" ? "Create with open page" : "Create with sign-in required";
  updateRoomButton.disabled = !selectedRoomFormReady();
  roomSlugInput.readOnly = Boolean(state.selectedRoom);
  roomOwnerField.hidden = !personal;
  roomOwnerInput.required = Boolean(personal && !state.selectedRoom && !v2PersonalDraft);
  roomOwnerInput.readOnly = Boolean(state.selectedRoom) || v2PersonalDraft;
  roomOwnerInput.placeholder = unownedPersonal ? personalOwnerHandoffHint : "Required for a personal workspace";
  standardOwnerForm.hidden = !state.adminAuthorized || !selectedRoomFormReady() || state.selectedRoom?.ownerAssignmentRevision === undefined;
  for (const control of Array.from(standardOwnerForm.elements)) {
    if (control instanceof HTMLInputElement || control instanceof HTMLButtonElement) control.disabled = ownerAssignmentInFlight;
  }
  for (const control of [roomNameInput, assetSelect, primaryColorInput, accentColorInput, featureVoiceInput, featureSpatialInput,
    featureShareInput, avatarEnabledInput, avatarCatalogUrlInput, avatarQualitySelect, avatarFallbackInput, avatarSeatsInput]) control.disabled = hydrating;
  roomVisibilitySelect.disabled = Boolean(personal) || hydrating;
  guestAccessInput.disabled = Boolean(personal) || hydrating;
  sceneBundleSelect.disabled = reference || hydrating;
  sceneBundleVersionSelect.disabled = reference || hydrating;
  bindSceneBundleButton.disabled = reference || !state.selectedRoom || hydrating;
  templateSummary.textContent = state.selectedTemplate ? `${templateDefaultsSummary(state.selectedTemplate)}${state.selectedRoom ? " · saved template binding" : ""}${reference ? " · scene locked to this version" : ""}${v2PersonalDraft ? ` · ${personalOwnerHandoffHint}` : ""}` : "";
  for (const radio of Array.from(templateCards.querySelectorAll<HTMLInputElement>("input[type=radio]"))) radio.checked = radio.value === state.selectedTemplate?.templateId;
}

function beginRoomDraft(): void {
  roomSelectionGeneration++;
  initializedForm = undefined;
  selectedInviteId = undefined;
  state.selectedRoom = undefined; state.selectedRoomManifest = undefined;
  state.selectedRoomDiagnostics = []; state.selectedRoomInvites = []; state.selectedWaitingRoomRequests = [];
  renderTemplateOptions();
  state.selectedTemplate = state.templates[0];
  templateSelect.value = state.selectedTemplate?.templateId ?? "";
  roomNameInput.value = "New room"; roomSlugInput.value = "new-room"; roomSlugTouched = false;
  roomOwnerInput.value = "";
  standardOwnerInput.value = "";
  draftPageVisibility = "public";
  applySelectedTemplateDefaults();
  render();
}

adminTokenInput.value = storedAdminToken;

function slugifyRoomName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "new-room";
}

function selectedSceneBundlePublicUrl(): string | undefined {
  if (!sceneBundleSelect.value) return undefined;
  const selectedVersion = sceneBundleVersionSelect.value
    ? state.sceneBundleVersions.find((bundle) => bundle.version === sceneBundleVersionSelect.value)
    : undefined;
  const currentVersion = state.sceneBundleVersions.find((bundle) => bundle.isCurrent);
  return selectedVersion?.publicUrl ?? currentVersion?.publicUrl ?? state.selectedSceneBundle?.publicUrl;
}

function roomSceneBundleLabel(room: typeof state.rooms[number]): string {
  if (!room.sceneBundleUrl) return "bundle:fallback";
  const bundle = state.sceneBundles.find((item) => item.publicUrl === room.sceneBundleUrl);
  if (bundle) return `bundle:${bundle.bundleId}@${bundle.version}`;
  return `bundle:${room.sceneBundleUrl.split("/").slice(-3).join("/")}`;
}

function roomStatusLabel(room: typeof state.rooms[number]): string {
  return room.status === "disabled" || room.disabledAt ? "disabled" : "active";
}

function renderAuthorizationState(): void {
  dashboardContent.dataset.authorized = state.adminAuthorized ? "true" : "false";
  dashboardAuthStatus.textContent = state.adminAuthorized
    ? `Admin dashboard authorized as ${state.controlPlaneSession?.actor.actorId ?? "admin"}.`
    : adminTokenInput.value.trim()
      ? "Admin token not verified. Actions will be denied until a valid token is applied."
      : "Admin token required for dashboard actions.";
  const actionButtons = [
    createRoomButton,
    updateRoomButton,
    disableRoomButton,
    enableRoomButton,
    deleteRoomButton,
    bindSceneBundleButton,
    setCurrentSceneBundleButton,
    markSceneBundleObsoleteButton,
    createInviteButton,
    revokeInviteButton,
    createSceneBundleVersionButton,
    createAssetButton,
    updateAssetButton,
    deleteAssetButton,
    createTenantButton,
    updateTenantButton,
    deleteTenantButton
  ];
  actionButtons.forEach((button) => {
    button.hidden = !state.adminAuthorized;
  });
}

function roomSlugValidationError(): string | null {
  if (state.selectedRoom) return null;
  const slug = roomSlugInput.value.trim();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 3 || slug.length > 64) {
    return "invalid_room_slug";
  }
  if (state.rooms.some((room) => room.roomId === slug)) {
    return "room_slug_conflict";
  }
  if (state.selectedTemplate?.defaults?.roomType === "personal" && identityFloor() === 1 && !/^[A-Za-z0-9._:-]{3,128}$/.test(roomOwnerInput.value.trim())) return "missing_personal_room_owner";
  return null;
}

function renderRoomPreview(): void {
  const validationError = roomSlugValidationError();
  roomValidationMessage.textContent = validationError === "room_slug_conflict"
    ? "Room slug already exists."
    : validationError === "invalid_room_slug"
      ? "Use 3-64 lowercase letters, numbers, and single hyphens."
      : validationError === "missing_personal_room_owner" ? "Enter the owner participant ID for this private workspace."
      : "";
  const roomUrl = roomSlugInput.value.trim() ? createRoomUrl(apiBaseUrl, roomSlugInput.value.trim()) : "";
  roomPreview.textContent = JSON.stringify({
    slug: roomSlugInput.value.trim(),
    name: roomNameInput.value.trim(),
    tenantId: tenantSelect.value,
    templateId: templateSelect.value,
    templateVersion: state.selectedTemplate?.currentVersion,
    visibility: roomVisibilitySelect.value,
    guestAllowed: guestAccessInput.checked,
    sceneBundleUrl: state.selectedRoom?.sceneBundleUrl ?? selectedSceneBundlePublicUrl() ?? (state.selectedTemplate?.defaults ? "Locked reference scene" : "fallback scene"),
    roomUrl
  }, null, 2);
}

function render(): void {
  if (state.selectedRoom) state.selectedRoomInvites = withoutUnusableInviteLinks(state.selectedRoomInvites, state.selectedRoom.roomId);
  renderAuthorizationState();
  syncTemplateForm();
  publishStatus.textContent = state.statusMessage ?? state.publishStatus;
  const selectedRoomUrl = state.selectedRoom?.aboutUrl ?? state.selectedRoom?.roomLink;
  roomLink.href = selectedRoomUrl ?? "#";
  roomLink.textContent = selectedRoomUrl ?? "";
  templateDetail.textContent = state.selectedTemplate
    ? JSON.stringify(state.selectedTemplate, null, 2)
    : "Select a template to inspect details";
  const visibleRooms = state.roomFilterTenantId
    ? state.rooms.filter((room) => room.tenantId === state.roomFilterTenantId)
    : state.rooms;
  roomsList.replaceChildren(
    ...visibleRooms.map((room) => {
      const item = document.createElement("li");
      const inspect = document.createElement("button");
      inspect.type = "button";
      inspect.textContent = `${room.name} (${room.templateId}) type:${room.roomType ?? "standard"} [${room.visibility ?? "public"}] status:${roomStatusLabel(room)} ${roomSceneBundleLabel(room)}${room.assetIds?.length ? ` assets:${room.assetIds.length}` : ""}${room.theme ? ` theme:${room.theme.primaryColor}` : ""}`;
      inspect.addEventListener("click", () => {
        void selectRoom(room);
      });
      const openLink = document.createElement("a");
      openLink.href = room.aboutUrl ?? room.roomLink;
      openLink.textContent = "open";
      openLink.target = "_blank";
      openLink.rel = "noreferrer";
      item.appendChild(inspect);
      item.appendChild(document.createTextNode(" "));
      item.appendChild(openLink);
      return item;
    })
  );
  roomDetail.textContent = state.selectedRoom
    ? JSON.stringify({
        room: state.selectedRoom,
        selectedSceneBundle: state.selectedSceneBundle,
        manifest: state.selectedRoomManifest,
        invites: state.selectedRoomInvites,
        waitingRoom: state.selectedWaitingRoomRequests,
        diagnostics: state.selectedRoomDiagnostics.slice(-5)
      }, null, 2)
    : "Select a room to inspect details";
  const keepInviteId = selectedInviteId;
  inviteSelect.replaceChildren(
    ...state.selectedRoomInvites.map((invite) => {
      const option = document.createElement("option");
      option.value = invite.inviteId;
      option.textContent = `${invite.inviteId.slice(0, 8)} expires:${invite.expiresAt}${invite.revokedAt ? " [revoked]" : ""}${invite.waitingRoomEnabled ? " [waiting]" : ""}`;
      return option;
    })
  );
  const selectedInvite = state.selectedRoomInvites.find(invite => invite.inviteId === keepInviteId) ?? state.selectedRoomInvites[0];
  selectedInviteId = selectedInvite?.inviteId;
  inviteSelect.value = selectedInviteId ?? "";
  inviteLink.href = selectedInvite?.inviteLink ?? "#";
  inviteLink.textContent = selectedInvite?.inviteLink ?? "";
  const selectedRoomDisabled = state.selectedRoom ? roomStatusLabel(state.selectedRoom) === "disabled" : false;
  disableRoomButton.hidden = !state.adminAuthorized || selectedRoomDisabled;
  enableRoomButton.hidden = !state.adminAuthorized || !selectedRoomDisabled;
  waitingRoomList.replaceChildren(
    ...state.selectedWaitingRoomRequests.map((request) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${request.displayName} (${request.participantId}) ${request.status}`;
      item.appendChild(label);
      if (request.status === "pending" && state.selectedRoom) {
        const approve = document.createElement("button");
        approve.type = "button";
        approve.textContent = "approve";
        approve.addEventListener("click", () => {
          void decideSelectedWaitingRequest(request.requestId, "approve");
        });
        const reject = document.createElement("button");
        reject.type = "button";
        reject.textContent = "reject";
        reject.addEventListener("click", () => {
          void decideSelectedWaitingRequest(request.requestId, "reject");
        });
        item.appendChild(document.createTextNode(" "));
        item.appendChild(approve);
        item.appendChild(document.createTextNode(" "));
        item.appendChild(reject);
      }
      return item;
    })
  );
  tenantsList.replaceChildren(
    ...state.tenants.map((tenant) => {
      const item = document.createElement("li");
      const selectButton = document.createElement("button");
      selectButton.type = "button";
      selectButton.textContent = `${tenant.name} (${tenant.tenantId})`;
      selectButton.addEventListener("click", () => {
        state.selectedTenant = tenant;
        tenantSelect.value = tenant.tenantId;
        tenantNameInput.value = tenant.name;
        render();
      });
      item.appendChild(selectButton);
      return item;
    })
  );
  assetsList.replaceChildren(
    ...state.assets.map((asset) => {
      const item = document.createElement("li");
      const selectButton = document.createElement("button");
      selectButton.type = "button";
      selectButton.textContent = `${asset.kind}: ${asset.url} -> ${asset.processedUrl ?? asset.url} [${asset.validationStatus ?? "validated"}]`;
      selectButton.addEventListener("click", () => {
        state.selectedAsset = asset;
        assetKindInput.value = asset.kind;
        assetUrlInput.value = asset.url;
        assetProcessedUrlInput.value = asset.processedUrl ?? asset.url;
        assetStatusSelect.value = asset.validationStatus ?? "validated";
        render();
      });
      item.appendChild(selectButton);
      return item;
    })
  );
  sceneBundlesList.replaceChildren(
    ...state.sceneBundles.map((bundle) => {
      const item = document.createElement("li");
      const selectButton = document.createElement("button");
      selectButton.type = "button";
      selectButton.textContent = `${bundle.bundleId} ${bundle.version}${bundle.isCurrent ? " [current]" : ""} ${bundle.entryScene ?? bundle.storageKey} ${bundle.sizeBytes ? `${Math.round(bundle.sizeBytes / 1024)} KiB` : ""}`;
      selectButton.addEventListener("click", () => {
        state.selectedSceneBundle = bundle;
        sceneBundleSelect.value = bundle.bundleId;
        sceneBundleIdInput.value = bundle.bundleId;
        sceneBundleVersionInput.value = bundle.version;
        sceneBundleStorageKeyInput.value = bundle.storageKey;
        render();
      });
      item.appendChild(selectButton);
      if (bundle.previewUrl) {
        const preview = document.createElement("img");
        preview.src = bundle.previewUrl;
        preview.alt = `${bundle.bundleId} preview`;
        preview.className = "scene-bundle-preview";
        item.appendChild(document.createTextNode(" "));
        item.appendChild(preview);
      }
      return item;
    })
  );
  renderRoomPreview();
}

function selectionCurrent(generation: number, roomId: string): boolean {
  return generation === roomSelectionGeneration && state.selectedRoom?.roomId === roomId;
}

/** Update is available only after normal selection initializes this room's editable fields. */
function selectedRoomFormReady(): boolean {
  return Boolean(initializedForm && selectionCurrent(initializedForm.generation, initializedForm.roomId));
}

async function selectRoom(room: typeof state.selectedRoom, preserveDraft = false): Promise<void> {
  if (!room) {
    return;
  }
  const roomId = room.roomId, generation = preserveDraft ? roomSelectionGeneration : ++roomSelectionGeneration;
  if (state.selectedRoom?.roomId !== roomId) {
    state.selectedRoomInvites = []; state.selectedWaitingRoomRequests = []; selectedInviteId = undefined;
    state.selectedRoomManifest = undefined; state.selectedRoomDiagnostics = [];
    standardOwnerInput.value = "";
  }
  state.selectedRoom = room;
  if (!preserveDraft) render();
  const metadataSequence = ++roomMetadataReadSequence;
  const metadata = await fetchRoomMetadata(apiBaseUrl, roomId, currentAuth());
  if (!selectionCurrent(generation, roomId)) return;
  if (metadataSequence >= appliedRoomMetadataReadSequence) {
    appliedRoomMetadataReadSequence = metadataSequence;
    state.selectedRoom = metadata;
  }
  room = state.selectedRoom!;
  const inviteRevision = inviteListRevision;
  const inviteSequence = ++inviteReadSequence;
  const [manifest, diagnostics, invites, requests] = await Promise.all([
    fetchRoomManifest(apiBaseUrl, roomId, currentAuth()), fetchRoomDiagnostics(apiBaseUrl, roomId, currentAuth()),
    listRoomInvites(apiBaseUrl, roomId, currentAuth()).catch(() => null),
    listWaitingRoomRequests(apiBaseUrl, roomId, currentAuth()).catch(() => [])
  ]);
  if (!selectionCurrent(generation, roomId)) return;
  const sceneBundle = state.sceneBundles.find(bundle => bundle.publicUrl === manifest.sceneBundle?.url);
  const versions = sceneBundle ? await listSceneBundleVersions(apiBaseUrl, sceneBundle.bundleId).catch(() => []) : [];
  if (!selectionCurrent(generation, roomId)) return;
  room = state.selectedRoom!;
  state.selectedRoomManifest = manifest; state.selectedRoomDiagnostics = diagnostics;
  applyInviteListIfFresh(inviteRevision, inviteSequence, roomId, invites);
  state.selectedWaitingRoomRequests = requests; state.selectedSceneBundle = sceneBundle; state.sceneBundleVersions = versions;
  roomOwnerInput.value = displayOwnerParticipantId(state.selectedRoom) ?? "";
  if (preserveDraft) { render(); return; }
  const snapshot = room.templateSnapshot ?? state.selectedRoomManifest.templateSnapshot;
  state.selectedTemplate = snapshot ? { templateId: room.templateId, label: snapshot.label, assetSlots: snapshot.assetSlots, currentVersion: room.templateVersion ?? snapshot.version, description: snapshot.description, defaults: snapshot.defaults }
    : state.templates.find(template => template.templateId === room.templateId);
  const pinned = document.createElement("option"); pinned.value = room.templateId;
  pinned.textContent = `${state.selectedTemplate?.label ?? room.templateId} v${room.templateVersion ?? "0.1.0"} (saved)`;
  templateSelect.replaceChildren(pinned);
  roomNameInput.value = room.name;
  roomSlugInput.value = room.roomId;
  roomSlugTouched = true;
  templateSelect.value = room.templateId;
  primaryColorInput.value = room.theme?.primaryColor ?? "#5fc8ff";
  accentColorInput.value = room.theme?.accentColor ?? "#163354";
  featureVoiceInput.checked = room.features?.voice ?? true;
  featureSpatialInput.checked = room.features?.spatialAudio ?? true;
  featureShareInput.checked = room.features?.screenShare ?? true;
  roomVisibilitySelect.value = room.visibility ?? state.selectedRoomManifest?.access.visibility ?? "public";
  guestAccessInput.checked = room.guestAllowed ?? state.selectedRoomManifest?.access.guestAllowed ?? true;
  avatarEnabledInput.checked = room.avatarConfig?.avatarsEnabled ?? state.selectedRoomManifest?.avatars?.avatarsEnabled ?? false;
  avatarCatalogUrlInput.value = room.avatarConfig?.avatarCatalogUrl ?? state.selectedRoomManifest?.avatars?.avatarCatalogUrl ?? "/assets/avatars/catalog.v1.json";
  avatarQualitySelect.value = room.avatarConfig?.avatarQualityProfile ?? state.selectedRoomManifest?.avatars?.avatarQualityProfile ?? "desktop-standard";
  avatarFallbackInput.checked = room.avatarConfig?.avatarFallbackCapsulesEnabled ?? state.selectedRoomManifest?.avatars?.avatarFallbackCapsulesEnabled ?? true;
  avatarSeatsInput.checked = room.avatarConfig?.avatarSeatsEnabled ?? state.selectedRoomManifest?.avatars?.avatarSeatsEnabled ?? false;
  const assetIds = new Set(room.assetIds ?? []);
  Array.from(assetSelect.options).forEach((option) => {
    option.selected = assetIds.has(option.value);
  });
  sceneBundleSelect.value = state.selectedSceneBundle?.bundleId ?? "";
  sceneBundleVersionSelect.replaceChildren(
    (() => {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "Current version";
      return option;
    })(),
    ...state.sceneBundleVersions.map((bundle) => {
      const option = document.createElement("option");
      option.value = bundle.version;
      option.textContent = `${bundle.version}${bundle.isCurrent ? " [current]" : ""}${bundle.status ? ` [${bundle.status}]` : ""}`;
      return option;
    })
  );
  sceneBundleVersionSelect.value = state.selectedSceneBundle?.version ?? "";
  initializedForm = { generation, roomId };
  render();
}

function startSelectedRoomPolling(): void {
  if (selectedRoomPoll) {
    window.clearInterval(selectedRoomPoll);
  }
  selectedRoomPoll = window.setInterval(() => {
    if (!state.selectedRoom) {
      return;
    }
    void selectRoom(state.selectedRoom, true);
  }, 5000);
}

function applyInviteListIfFresh(revision: number, sequence: number, roomId: string, invites: RoomInviteRecord[] | null): void {
  if (invites === null) return;
  if (sequence < appliedInviteReadSequence) return;
  if (revision !== inviteListRevision) { void refreshSelectedRoomAccessState(); return; }
  appliedInviteReadSequence = sequence;
  state.selectedRoomInvites = mergeKnownInviteLinks(state.selectedRoomInvites, invites, roomId);
}

async function refreshSelectedRoomAccessState(): Promise<void> {
  if (!state.selectedRoom) {
    return;
  }
  const roomId = state.selectedRoom.roomId, generation = roomSelectionGeneration, inviteRevision = inviteListRevision;
  const inviteSequence = ++inviteReadSequence;
  const [invites, requests] = await Promise.all([
    listRoomInvites(apiBaseUrl, roomId, currentAuth()).catch(() => null),
    listWaitingRoomRequests(apiBaseUrl, roomId, currentAuth()).catch(() => [])
  ]);
  if (selectionCurrent(generation, roomId)) {
    applyInviteListIfFresh(inviteRevision, inviteSequence, roomId, invites);
    state.selectedWaitingRoomRequests = requests;
  }
  render();
}

async function refreshSelectedRoomForInvite(roomId: string): Promise<RoomRecord> {
  const generation = roomSelectionGeneration;
  const sequence = ++roomMetadataReadSequence;
  const room = await fetchRoomMetadata(apiBaseUrl, roomId, currentAuth());
  if (!selectionCurrent(generation, roomId)) throw new Error("room_selection_changed");
  if (sequence < appliedRoomMetadataReadSequence) return state.selectedRoom!;
  appliedRoomMetadataReadSequence = sequence;
  state.selectedRoom = room; roomOwnerInput.value = displayOwnerParticipantId(room) ?? "";
  return room;
}

async function decideSelectedWaitingRequest(requestId: string, decision: "approve" | "reject"): Promise<void> {
  if (!state.selectedRoom) {
    return;
  }
  state.publishStatus = "publishing";
  state.statusMessage = `waiting-room-${decision}`;
  render();
  try {
    await decideWaitingRoomRequest(apiBaseUrl, state.selectedRoom.roomId, requestId, decision, currentAuth());
    state.publishStatus = "published";
    state.statusMessage = `waiting-room-${decision}ed`;
    await refreshSelectedRoomAccessState();
  } catch (error) {
    state.publishStatus = "failed";
    state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
    render();
  }
}

function currentAuth(): { adminToken?: string } {
  const token = adminTokenInput.value.trim();
  localStorage.setItem("vrata.controlPlaneAdminToken", token);
  return token ? { adminToken: token } : {};
}

async function verifyControlPlaneSession(options: { optimistic?: boolean } = {}): Promise<void> {
  const verificationSeq = ++authVerificationSeq;
  const token = adminTokenInput.value.trim();
  localStorage.setItem("vrata.controlPlaneAdminToken", token);
  if (!token) {
    state.adminAuthorized = false;
    state.controlPlaneSession = undefined;
    render();
    return;
  }
  if (options.optimistic) {
    state.adminAuthorized = false;
    state.controlPlaneSession = undefined;
    state.statusMessage = "admin-token-pending";
    render();
  }
  try {
    const session = await fetchControlPlaneSession(apiBaseUrl, currentAuth());
    if (verificationSeq !== authVerificationSeq) return;
    const rooms = await listRooms(apiBaseUrl, currentAuth());
    if (verificationSeq !== authVerificationSeq) return;
    state.controlPlaneSession = session;
    state.adminAuthorized = true;
    state.rooms = rooms;
    state.statusMessage = "admin-dashboard-authorized";
  } catch (error) {
    if (verificationSeq !== authVerificationSeq) return;
    state.adminAuthorized = false;
    state.controlPlaneSession = undefined;
    state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed:admin_dashboard_auth";
  }
  render();
}

function collectAvatarConfig(): {
  avatarsEnabled: boolean;
  avatarCatalogUrl?: string;
  avatarQualityProfile: "mobile-lite" | "desktop-standard" | "xr";
  avatarFallbackCapsulesEnabled: boolean;
  avatarSeatsEnabled: boolean;
} {
  return {
    avatarsEnabled: avatarEnabledInput.checked,
    avatarCatalogUrl: avatarCatalogUrlInput.value.trim() || undefined,
    avatarQualityProfile: avatarQualitySelect.value as "mobile-lite" | "desktop-standard" | "xr",
    avatarFallbackCapsulesEnabled: avatarFallbackInput.checked,
    avatarSeatsEnabled: avatarSeatsInput.checked
  };
}

function renderTenantOptions(): void {
  tenantSelect.replaceChildren(
    ...state.tenants.map((tenant) => {
      const option = document.createElement("option");
      option.value = tenant.tenantId;
      option.textContent = tenant.name;
      return option;
    })
  );
  roomFilterTenant.replaceChildren(
    (() => {
      const allOption = document.createElement("option");
      allOption.value = "";
      allOption.textContent = "All tenants";
      return allOption;
    })(),
    ...state.tenants.map((tenant) => {
      const option = document.createElement("option");
      option.value = tenant.tenantId;
      option.textContent = tenant.name;
      return option;
    })
  );
}

function renderSceneBundleOptions(): void {
  sceneBundleSelect.replaceChildren(
    (() => {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No registered bundle";
      return option;
    })(),
    ...state.sceneBundles.map((bundle) => {
      const option = document.createElement("option");
      option.value = bundle.bundleId;
      option.textContent = `${bundle.bundleId} (${bundle.version})${bundle.isCurrent ? " [current]" : ""}`;
      return option;
    })
  );
  if (state.selectedSceneBundle) {
    sceneBundleSelect.value = state.selectedSceneBundle.bundleId;
  }
}

async function bootstrap(): Promise<void> {
  state.templates = await fetchTemplates(apiBaseUrl);
  state.tenants = await listTenants(apiBaseUrl);
  state.rooms = await listRooms(apiBaseUrl, currentAuth());
  state.sceneBundles = await listSceneBundles(apiBaseUrl).catch(() => []);
  state.assets = await listAssets(apiBaseUrl);
  renderTenantOptions();
  renderTemplateOptions();
  state.selectedTemplate = state.templates[0];
  if (state.selectedTemplate) {
    templateSelect.value = state.selectedTemplate.templateId;
  }
  assetSelect.replaceChildren(
    ...state.assets.map((asset) => {
      const option = document.createElement("option");
      option.value = asset.assetId;
      option.textContent = `${asset.kind}: ${asset.url}`;
      return option;
    })
  );
  renderSceneBundleOptions();
  if (state.sceneBundles[0]) {
    sceneBundleIdInput.value = state.sceneBundles[0].bundleId;
  }
  applySelectedTemplateDefaults();
  render();
  if (adminTokenInput.value.trim()) {
    await verifyControlPlaneSession();
  }
  startSelectedRoomPolling();
}

applyAdminTokenButton.addEventListener("click", () => {
  void verifyControlPlaneSession({ optimistic: true });
});

adminTokenInput.addEventListener("input", () => {
  void verifyControlPlaneSession({ optimistic: true });
});

sceneBundleSelect.addEventListener("change", () => {
  const selected = state.sceneBundles.find((bundle) => bundle.bundleId === sceneBundleSelect.value);
  state.selectedSceneBundle = selected;
  sceneBundleIdInput.value = selected?.bundleId ?? sceneBundleIdInput.value;
  if (!selected) {
    state.sceneBundleVersions = [];
    sceneBundleVersionSelect.replaceChildren();
    render();
    return;
  }
  void listSceneBundleVersions(apiBaseUrl, selected.bundleId)
    .then((versions) => {
      state.sceneBundleVersions = versions;
      sceneBundleVersionSelect.replaceChildren(
        ...versions.map((bundle) => {
          const option = document.createElement("option");
          option.value = bundle.version;
          option.textContent = `${bundle.version}${bundle.isCurrent ? " [current]" : ""}${bundle.status ? ` [${bundle.status}]` : ""}`;
          return option;
        })
      );
      sceneBundleVersionSelect.value = selected.version;
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

templateSelect.addEventListener("change", () => {
  if (state.selectedRoom) return;
  const next = state.templates.find(template => template.templateId === templateSelect.value);
  if (next?.defaults && templateDefaultsDirty && !window.confirm("Changing the template resets the edited default settings. Continue?")) {
    templateSelect.value = state.selectedTemplate?.templateId ?? ""; syncTemplateForm(); return;
  }
  state.selectedTemplate = state.templates.find((template) => template.templateId === templateSelect.value);
  applySelectedTemplateDefaults();
  render();
});

newRoomButton.addEventListener("click", beginRoomDraft);
roomOwnerInput.addEventListener("input", renderRoomPreview);
for (const control of [primaryColorInput, accentColorInput, featureVoiceInput, featureSpatialInput, featureShareInput, roomVisibilitySelect, guestAccessInput, avatarEnabledInput, avatarCatalogUrlInput, avatarQualitySelect, avatarFallbackInput, avatarSeatsInput]) {
  control.addEventListener("input", () => { templateDefaultsDirty = true; });
  control.addEventListener("change", () => { templateDefaultsDirty = true; });
}

roomNameInput.addEventListener("input", () => {
  if (!roomSlugTouched) {
    roomSlugInput.value = slugifyRoomName(roomNameInput.value);
  }
  renderRoomPreview();
});

roomSlugInput.addEventListener("input", () => {
  roomSlugTouched = true;
  roomSlugInput.value = roomSlugInput.value.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  renderRoomPreview();
});

tenantSelect.addEventListener("change", () => {
  renderRoomPreview();
});

roomVisibilitySelect.addEventListener("change", () => {
  syncTemplateForm();
  renderRoomPreview();
});

pageVisibilitySelect.addEventListener("change", () => {
  draftPageVisibility = pageVisibilitySelect.value;
  syncTemplateForm();
});

guestAccessInput.addEventListener("change", () => {
  renderRoomPreview();
});

sceneBundleVersionSelect.addEventListener("change", () => {
  renderRoomPreview();
});

roomFilterTenant.addEventListener("change", () => {
  state.roomFilterTenantId = roomFilterTenant.value || undefined;
  render();
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (state.selectedRoom) return;
  const validationError = roomSlugValidationError();
  if (validationError) {
    state.publishStatus = "failed";
    state.statusMessage = `failed:${validationError}`;
    render();
    return;
  }
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  const floor = identityFloor();
  void createRoom(apiBaseUrl, {
    roomId: roomSlugInput.value.trim(),
    tenantId: tenantSelect.value,
    templateId: templateSelect.value,
    ...templateCreationFields(state.selectedTemplate, roomOwnerInput.value, floor),
    name: roomNameInput.value,
    ...(!state.selectedTemplate?.defaults ? { sceneBundleUrl: selectedSceneBundlePublicUrl() } : {}),
    assetIds: Array.from(assetSelect.selectedOptions).map((option) => option.value),
    visibility: roomVisibilitySelect.value as "public" | "unlisted" | "private",
    pageVisibility: pageVisibilitySelect.value === "public" ? "public" : "authenticated",
    guestAllowed: guestAccessInput.checked,
    avatarConfig: collectAvatarConfig(),
    theme: {
      primaryColor: primaryColorInput.value,
      accentColor: accentColorInput.value
    },
    features: {
      voice: featureVoiceInput.checked,
      spatialAudio: featureSpatialInput.checked,
      screenShare: featureShareInput.checked
    }
  }, currentAuth())
    .then(async (room) => {
      state.publishStatus = "published";
      state.statusMessage = "published";
      state.rooms = [room, ...state.rooms];
      try {
        await selectRoom(room);
        if (room.visibility === "private") {
          const inviteFields = personalRoomInviteFields(await refreshSelectedRoomForInvite(room.roomId));
          const invite = await createRoomInvite(apiBaseUrl, room.roomId, {
            expiresInSeconds: Number.parseInt(inviteTtlInput.value, 10) || 3600,
            waitingRoomEnabled: inviteWaitingRoomInput.checked,
            ...inviteFields
          }, currentAuth());
          if (state.selectedRoom?.roomId === room.roomId && invite.roomId === room.roomId) {
            state.selectedRoomInvites = mergeConfirmedInviteCreate(state.selectedRoomInvites, invite);
            selectedInviteId = invite.inviteId;
          }
          inviteListRevision++;
          state.statusMessage = inviteFields.role === "member" ? "published-member-invite-created" : "published-invite-created";
          render();
        }
      } catch (error) {
        state.statusMessage = error instanceof Error ? `published-followup-failed:${error.message}` : "published-followup-failed";
        render();
      }
    }, async (error: unknown) => {
      if (error instanceof Error && error.message === "identity_upgrade_required" && floor === 1) {
        await verifyControlPlaneSession();
        state.publishStatus = "failed";
        state.statusMessage = identityFloor() === 2
          ? `failed:identity_upgrade_required · Identity v2 is now required. Draft kept; the owner ID will not be sent. Review and create again. ${personalOwnerHandoffHint}`
          : "failed:identity_upgrade_required · The server requires an identity upgrade. Draft kept; ask an operator to complete the identity v2 handoff before creating this room.";
        render();
        return;
      }
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

copyRoomLinkButton.addEventListener("click", () => {
  const url = state.selectedRoom?.aboutUrl ?? state.selectedRoom?.roomLink;
  if (!url) {
    state.publishStatus = "failed";
    state.statusMessage = "failed:missing_room_url";
    render();
    return;
  }
  void (async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = url;
        textarea.style.position = "fixed";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      state.publishStatus = "published";
      state.statusMessage = "room-url-copied";
    } catch (error) {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed:copy_room_url";
    }
    render();
  })();
});

assetForm.addEventListener("submit", (event) => {
  event.preventDefault();
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  void uploadAsset(apiBaseUrl, {
    tenantId: tenantSelect.value,
    kind: assetKindInput.value,
    url: assetUrlInput.value,
    processedUrl: assetProcessedUrlInput.value,
    validationStatus: assetStatusSelect.value as "pending" | "validated" | "rejected"
  }, currentAuth())
    .then(async () => {
      state.publishStatus = "published";
      state.statusMessage = "published";
      state.assets = await listAssets(apiBaseUrl);
      assetSelect.replaceChildren(
        ...state.assets.map((asset) => {
          const option = document.createElement("option");
          option.value = asset.assetId;
          option.textContent = `${asset.kind}: ${asset.url}`;
          return option;
        })
      );
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

updateAssetButton.addEventListener("click", () => {
  const assetId = state.selectedAsset?.assetId;
  if (!assetId) return;
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  void updateAsset(apiBaseUrl, assetId, {
    tenantId: tenantSelect.value,
    kind: assetKindInput.value,
    url: assetUrlInput.value,
    processedUrl: assetProcessedUrlInput.value,
    validationStatus: assetStatusSelect.value as "pending" | "validated" | "rejected"
  }, currentAuth())
    .then(async (asset) => {
      state.publishStatus = "published";
      state.statusMessage = "updated";
      state.assets = await listAssets(apiBaseUrl);
      state.selectedAsset = asset;
      assetSelect.replaceChildren(
        ...state.assets.map((item) => {
          const option = document.createElement("option");
          option.value = item.assetId;
          option.textContent = `${item.kind}: ${item.url}`;
          return option;
        })
      );
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

deleteAssetButton.addEventListener("click", () => {
  const assetId = state.selectedAsset?.assetId;
  if (!assetId) return;
  state.publishStatus = "publishing";
  state.statusMessage = "deleting";
  render();
  void deleteAsset(apiBaseUrl, assetId, currentAuth())
    .then(async () => {
      state.publishStatus = "published";
      state.statusMessage = "deleted";
      state.assets = await listAssets(apiBaseUrl);
      state.selectedAsset = undefined;
      assetKindInput.value = "logo";
      assetUrlInput.value = "https://example.com/logo.png";
      assetProcessedUrlInput.value = "https://cdn.example.com/logo.glb";
      assetStatusSelect.value = "validated";
      assetSelect.replaceChildren(
        ...state.assets.map((item) => {
          const option = document.createElement("option");
          option.value = item.assetId;
          option.textContent = `${item.kind}: ${item.url}`;
          return option;
        })
      );
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

tenantForm.addEventListener("submit", (event) => {
  event.preventDefault();
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  void createTenant(apiBaseUrl, { name: tenantNameInput.value }, currentAuth())
    .then(async (tenant) => {
      state.publishStatus = "published";
      state.statusMessage = "published";
      state.tenants = await listTenants(apiBaseUrl);
      renderTenantOptions();
      tenantSelect.value = tenant.tenantId;
      roomFilterTenant.value = tenant.tenantId;
      state.selectedTenant = tenant;
      tenantNameInput.value = tenant.name;
      render();
    })
    .catch(() => {
      state.publishStatus = "failed";
      state.statusMessage = "failed";
      render();
    });
});

updateTenantButton.addEventListener("click", () => {
  const tenantId = tenantSelect.value;
  if (!tenantId) return;
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  void updateTenant(apiBaseUrl, tenantId, { name: tenantNameInput.value }, currentAuth())
    .then(async (tenant) => {
      state.publishStatus = "published";
      state.statusMessage = "updated";
      state.tenants = await listTenants(apiBaseUrl);
      state.selectedTenant = tenant;
      renderTenantOptions();
      tenantSelect.value = tenant.tenantId;
      roomFilterTenant.value = tenant.tenantId;
      render();
    })
    .catch(() => {
      state.publishStatus = "failed";
      state.statusMessage = "failed";
      render();
    });
});

deleteTenantButton.addEventListener("click", () => {
  const tenantId = tenantSelect.value;
  if (!tenantId) return;
  state.publishStatus = "publishing";
  state.statusMessage = "deleting";
  render();
  void deleteTenant(apiBaseUrl, tenantId, currentAuth())
    .then(async () => {
      state.publishStatus = "published";
      state.statusMessage = "deleted";
      state.tenants = await listTenants(apiBaseUrl);
      renderTenantOptions();
      state.selectedTenant = undefined;
      roomFilterTenant.value = "";
      tenantNameInput.value = "";
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

refreshRoomDetailButton.addEventListener("click", () => {
  if (!state.selectedRoom) {
    return;
  }
  void selectRoom(state.selectedRoom);
});

standardOwnerForm.addEventListener("submit", async event => {
  event.preventDefault();
  const room = state.selectedRoom;
  const participantId = standardOwnerInput.value.trim();
  if (!room || room.ownerAssignmentRevision === undefined || !participantId || standardOwnerForm.hidden || ownerAssignmentInFlight) return;
  const generation = roomSelectionGeneration;
  ownerAssignmentInFlight = true;
  render();
  try {
    const result = await assignFirstRoomOwner(apiBaseUrl, room.roomId, participantId, room.ownerAssignmentRevision, currentAuth());
    if (!selectionCurrent(generation, room.roomId)) return;
    appliedRoomMetadataReadSequence = ++roomMetadataReadSequence;
    state.selectedRoom = { ...state.selectedRoom!, currentOwnerParticipantId: result.ownerParticipantId, ownerAssignmentRevision: undefined };
    standardOwnerInput.value = "";
    state.statusMessage = `Space owner assigned: ${result.ownerParticipantId}`;
  } catch (error) {
    if (!selectionCurrent(generation, room.roomId)) return;
    const reason = error instanceof Error ? error.message : "unknown";
    state.statusMessage = reason === "authority_conflict" ? "Room authority changed. Review the current owner before retrying." : `Owner assignment failed: ${reason}`;
    if (reason === "authority_conflict") await selectRoom(state.selectedRoom, true).catch(() => {});
  } finally {
    ownerAssignmentInFlight = false;
    render();
  }
});

function createSelectedRoomInvite(forOwner = false): void {
  if (!state.selectedRoom) {
    return;
  }
  const roomId = state.selectedRoom.roomId;
  state.publishStatus = "publishing";
  state.statusMessage = "creating-invite";
  render();
  void refreshSelectedRoomForInvite(roomId).then(room => createRoomInvite(apiBaseUrl, roomId, {
    expiresInSeconds: Number.parseInt(inviteTtlInput.value, 10) || 3600,
    waitingRoomEnabled: inviteWaitingRoomInput.checked,
    ...(forOwner ? { role: "member" } : personalRoomInviteFields(room))
  }, currentAuth()))
    .then(async (invite) => {
      state.publishStatus = "published";
      state.statusMessage = "invite-created";
      if (state.selectedRoom?.roomId === roomId && invite.roomId === roomId) {
        state.selectedRoomInvites = mergeConfirmedInviteCreate(state.selectedRoomInvites, invite);
        selectedInviteId = invite.inviteId;
      }
      inviteListRevision++;
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
}

createInviteButton.addEventListener("click", () => createSelectedRoomInvite());
createOwnerInviteButton.addEventListener("click", () => createSelectedRoomInvite(true));

revokeInviteButton.addEventListener("click", () => {
  const roomId = state.selectedRoom?.roomId, inviteId = inviteSelect.value;
  if (!roomId || !inviteId) {
    return;
  }
  state.publishStatus = "publishing";
  state.statusMessage = "revoking-invite";
  render();
  void revokeRoomInvite(apiBaseUrl, roomId, inviteId, currentAuth())
    .then(async revoked => {
      state.publishStatus = "published";
      state.statusMessage = "invite-revoked";
      if (state.selectedRoom?.roomId === roomId && revoked.roomId === roomId) {
        const metadata: RoomInviteRecord = { ...revoked }; delete metadata.inviteLink;
        state.selectedRoomInvites = state.selectedRoomInvites.map(item => item.inviteId === metadata.inviteId ? metadata : item);
      }
      inviteListRevision++;
      render();
      await refreshSelectedRoomAccessState();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

inviteSelect.addEventListener("change", () => { selectedInviteId = inviteSelect.value; render(); });

bindSceneBundleButton.addEventListener("click", () => {
  if (!state.selectedRoom || !sceneBundleSelect.value) {
    return;
  }
  state.publishStatus = "publishing";
  state.statusMessage = "binding-scene-bundle";
  render();
  void bindRoomSceneBundle(apiBaseUrl, state.selectedRoom.roomId, sceneBundleSelect.value, currentAuth(), sceneBundleVersionSelect.value || undefined)
    .then(async (room) => {
      state.publishStatus = "published";
      state.statusMessage = "scene-bundle-bound";
      state.rooms = state.rooms.map((item) => item.roomId === room.roomId ? room : item);
      await selectRoom(room);
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

sceneBundleForm.addEventListener("submit", (event) => {
  event.preventDefault();
  state.publishStatus = "publishing";
  const selectedFile = sceneBundleFileInput.files?.[0];
  state.statusMessage = selectedFile ? "uploading-scene-bundle" : "publishing-scene-bundle-version";
  render();
  const operation = selectedFile
    ? uploadSceneBundleZip(apiBaseUrl, {
      bundleId: sceneBundleIdInput.value.trim() || undefined,
      version: sceneBundleVersionInput.value.trim() || undefined,
      file: selectedFile
    }, currentAuth())
    : createSceneBundleVersion(apiBaseUrl, sceneBundleIdInput.value.trim(), {
      version: sceneBundleVersionInput.value.trim(),
      storageKey: sceneBundleStorageKeyInput.value.trim()
    }, currentAuth());

  void operation
    .then(async (bundle) => {
      state.publishStatus = "published";
      state.statusMessage = selectedFile ? "scene-bundle-uploaded" : "scene-bundle-version-created";
      state.sceneBundles = await listSceneBundles(apiBaseUrl);
      state.selectedSceneBundle = state.sceneBundles.find((item) => item.bundleId === bundle.bundleId) ?? bundle;
      sceneBundleIdInput.value = bundle.bundleId;
      sceneBundleVersionInput.value = bundle.version;
      sceneBundleStorageKeyInput.value = bundle.storageKey;
      sceneBundleFileInput.value = "";
      renderSceneBundleOptions();
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

setCurrentSceneBundleButton.addEventListener("click", () => {
  if (!sceneBundleSelect.value || !sceneBundleVersionSelect.value) return;
  state.publishStatus = "publishing";
  state.statusMessage = "setting-current-scene-bundle-version";
  render();
  void setCurrentSceneBundleVersion(apiBaseUrl, sceneBundleSelect.value, sceneBundleVersionSelect.value, currentAuth())
    .then(async () => {
      state.publishStatus = "published";
      state.statusMessage = "scene-bundle-current-updated";
      state.sceneBundles = await listSceneBundles(apiBaseUrl);
      state.sceneBundleVersions = await listSceneBundleVersions(apiBaseUrl, sceneBundleSelect.value);
      renderSceneBundleOptions();
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

markSceneBundleObsoleteButton.addEventListener("click", () => {
  if (!sceneBundleSelect.value || !sceneBundleVersionSelect.value) return;
  state.publishStatus = "publishing";
  state.statusMessage = "marking-scene-bundle-obsolete";
  render();
  void updateSceneBundleVersionStatus(apiBaseUrl, sceneBundleSelect.value, sceneBundleVersionSelect.value, "obsolete", currentAuth())
    .then(async () => {
      state.publishStatus = "published";
      state.statusMessage = "scene-bundle-version-obsolete";
      state.sceneBundleVersions = await listSceneBundleVersions(apiBaseUrl, sceneBundleSelect.value);
      state.sceneBundles = await listSceneBundles(apiBaseUrl);
      renderSceneBundleOptions();
      render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

function setSelectedRoomDisabled(disabled: boolean): void {
  if (!state.selectedRoom) {
    return;
  }
  const roomId = state.selectedRoom.roomId;
  state.publishStatus = "publishing";
  state.statusMessage = disabled ? "disabling-room" : "enabling-room";
  render();
  void setRoomDisabled(apiBaseUrl, roomId, disabled, currentAuth())
    .then(async (room) => {
      state.publishStatus = "published";
      state.statusMessage = disabled ? "room-disabled" : "room-enabled";
      state.rooms = state.rooms.map((item) => item.roomId === room.roomId ? room : item);
      await selectRoom(room);
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
}

disableRoomButton.addEventListener("click", () => {
  setSelectedRoomDisabled(true);
});

enableRoomButton.addEventListener("click", () => {
  setSelectedRoomDisabled(false);
});

deleteRoomButton.addEventListener("click", () => {
  if (!state.selectedRoom) {
    return;
  }
  const roomId = state.selectedRoom.roomId;
  state.publishStatus = "publishing";
  state.statusMessage = "deleting";
  render();
  void deleteRoom(apiBaseUrl, roomId, currentAuth())
    .then(() => {
      state.publishStatus = "published";
      state.statusMessage = "deleted";
      state.rooms = state.rooms.filter((room) => room.roomId !== roomId);
      roomSelectionGeneration++;
      state.selectedRoom = undefined;
      state.selectedRoomManifest = undefined;
      state.selectedRoomDiagnostics = [];
      state.selectedRoomInvites = [];
      state.selectedWaitingRoomRequests = [];
      beginRoomDraft();
    })
    .catch(() => {
      state.publishStatus = "failed";
      state.statusMessage = "failed";
      render();
    });
});

updateRoomButton.addEventListener("click", () => {
  if (!state.selectedRoom || !selectedRoomFormReady()) {
    return;
  }
  const roomId = state.selectedRoom.roomId, generation = roomSelectionGeneration;
  state.publishStatus = "publishing";
  state.statusMessage = "publishing";
  render();
  void updateRoom(apiBaseUrl, roomId, {
    name: roomNameInput.value,
    assetIds: Array.from(assetSelect.selectedOptions).map((option) => option.value),
    visibility: roomVisibilitySelect.value as "public" | "unlisted" | "private",
    guestAllowed: guestAccessInput.checked,
    avatarConfig: collectAvatarConfig(),
    theme: {
      primaryColor: primaryColorInput.value,
      accentColor: accentColorInput.value
    },
    features: {
      voice: featureVoiceInput.checked,
      spatialAudio: featureSpatialInput.checked,
      screenShare: featureShareInput.checked
    }
  }, currentAuth())
    .then(async (room) => {
      state.publishStatus = "published";
      state.statusMessage = "updated";
      state.rooms = state.rooms.map((item) => item.roomId === room.roomId ? room : item);
      if (selectionCurrent(generation, room.roomId)) await selectRoom(room);
      else render();
    })
    .catch((error: unknown) => {
      state.publishStatus = "failed";
      state.statusMessage = error instanceof Error ? `failed:${error.message}` : "failed";
      render();
    });
});

void bootstrap();
