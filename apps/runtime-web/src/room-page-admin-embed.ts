import { t, type RuntimeLocale } from "./i18n/i18n.js";
import { mountRoomPageAdmin } from "./room-page-admin.js";
import { createRoomPageAdminClient, type RoomPageAdminTransport } from "./room-page-admin-client.js";

export type RoomPageAdminClient = RoomPageAdminTransport;
export type RoomPageAdminNavigation = {
  target: "about" | "meeting";
  roomId: string;
  /** Portal delivery of the room. `null` (only for "about") means the panel has no loaded room to tell. */
  managed: boolean | null;
};
export interface RoomPageAdminMountOptions {
  roomId: string;
  locale: RuntimeLocale;
  client: RoomPageAdminClient;
  navigate(target: RoomPageAdminNavigation): void;
}

/** Mounts one isolated panel. The host owns authentication, URLs, navigation and the artifact's origin. */
export function mount(container: HTMLElement, options: RoomPageAdminMountOptions) {
  if (!options.roomId) throw new Error("room_page_admin_room_required");
  const document = container.ownerDocument;
  const shell = document.createElement("div");
  shell.className = "room-page-admin-embed";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "room-page-admin-back";
  back.textContent = t("pageAdmin.back", {}, options.locale);
  back.addEventListener("click", () => options.navigate({ target: "about", roomId: options.roomId, managed: panel.managed() }));
  const root = document.createElement("div");
  shell.append(back, root);
  container.replaceChildren(shell);

  const client = createRoomPageAdminClient(options.client, {
    meeting: { open: managed => options.navigate({ target: "meeting", roomId: options.roomId, managed }) }
  });
  const panel = mountRoomPageAdmin(root, client, { locale: options.locale });
  let mounted = true;
  const recheck = () => { if (mounted && !document.hidden) void panel.load(true); };
  const recheckOnReturn = () => { if (mounted && !document.hidden) void panel.load(true, true); };
  const view = document.defaultView;
  const check = view?.setInterval(recheck, 10_000);
  document.addEventListener("visibilitychange", recheckOnReturn);
  void panel.load();

  return {
    unmount() {
      if (!mounted) return;
      mounted = false;
      if (check !== undefined) view?.clearInterval(check);
      document.removeEventListener("visibilitychange", recheckOnReturn);
      panel.unmount();
      shell.remove();
    }
  };
}
