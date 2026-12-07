import { RoomPluginAuthorError, type RoomPluginAuthorHttpClient } from "./plugins/author-http.js";
import { createRoomPluginAuthorPanel } from "./plugins/author-panel.js";
import { RoomPluginAuthorSession } from "./plugins/author-session.js";

/** The page session authorizes management only; no plugin source is loaded or executed by this view. */
export function mountRoomPagePlugins(root: HTMLElement, http: RoomPluginAuthorHttpClient,
  options: { onAccessDenied(): void; changed?(): void }) {
  const document = root.ownerDocument;
  root.innerHTML = `
    <h2 tabindex="-1" data-label="room.behaviors"></h2>
    <div id="room-plugin-author" class="room-plugin-author" hidden>
      <p class="audio-device-status" data-label="room.pluginHint"></p>
      <label for="room-plugin-upload-input" data-label="room.pluginPackage"></label>
      <input id="room-plugin-upload-input" type="file" accept=".json,application/json,application/octet-stream" />
      <button id="room-plugin-upload-button" type="button" disabled data-label="room.pluginUpload"></button>
      <p id="room-plugin-author-message" class="meeting-tool-status" role="status" aria-live="polite"></p>
      <div id="room-plugin-author-list"></div>
    </div>`;
  const find = <E extends Element>(selector: string) => root.querySelector<E>(selector)!;
  let allowed = false;

  async function guarded<T>(operation: Promise<T>): Promise<T> {
    try { return await operation; }
    catch (error) {
      // A closed room changes only this panel; the admin read still owns global access loss.
      if (error instanceof RoomPluginAuthorError && ["session", "unsupported"].includes(error.failure)) {
        options.onAccessDenied();
      }
      throw error;
    }
  }
  const client: RoomPluginAuthorHttpClient = {
    library: () => guarded(http.library()),
    upload: bytes => guarded(http.upload(bytes)),
    bind: (pluginId, expectedRevision, write, approval) => guarded(http.bind(pluginId, expectedRevision, write, approval)),
    unbind: (pluginId, expectedRevision) => guarded(http.unbind(pluginId, expectedRevision)),
    remove: packageId => guarded(http.remove(packageId))
  };
  const panel = createRoomPluginAuthorPanel({
    document,
    root: find("#room-plugin-author"),
    list: find("#room-plugin-author-list"),
    message: find("#room-plugin-author-message"),
    fileInput: find("#room-plugin-upload-input"),
    uploadButton: find("#room-plugin-upload-button"),
    upload: bytes => session.upload(bytes),
    apply: intent => session.apply(intent)
  });
  const session = new RoomPluginAuthorSession({
    http: client,
    context: () => ({ eligible: allowed, online: document.defaultView?.navigator.onLine ?? true }),
    render: state => panel.render(state),
    changed: () => options.changed?.()
  });
  const sync = () => session.sync();
  document.defaultView?.addEventListener("online", sync);
  document.defaultView?.addEventListener("offline", sync);

  return {
    heading: find<HTMLHeadingElement>("h2"),
    sync,
    refresh: () => session.refresh(),
    setAccess(next: boolean) {
      allowed = next;
      root.hidden = !next;
      session.sync();
    },
    unmount() {
      allowed = false;
      session.stop();
      document.defaultView?.removeEventListener("online", sync);
      document.defaultView?.removeEventListener("offline", sync);
      root.replaceChildren();
    }
  };
}
