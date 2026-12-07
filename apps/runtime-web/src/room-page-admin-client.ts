import { createRoomPluginAuthorHttp } from "./plugins/author-http.js";
import { RoomPageAdminError, type RoomPageAdminClient } from "./room-page-admin.js";
import { RoomSceneError } from "./room-page-scene-library.js";

export type RoomPageAdminMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export interface RoomPageAdminTransportRequest {
  method?: RoomPageAdminMethod;
  body?: BodyInit | object;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onUploadProgress?: (fraction: number) => void;
}
/** A host-owned narrow transport. Paths stay inside /api/v1/rooms/{roomId}; authentication belongs to the host. */
export interface RoomPageAdminTransport {
  request(path: string, init?: RoomPageAdminTransportRequest): Promise<Response>;
}

export function createRoomPageAdminClient(roomId: string, transport: RoomPageAdminTransport, options: {
  meetingUrl(managed: boolean): string;
  openMeeting?(managed: boolean): void;
  onReadResponse?(response: Response): void;
}): RoomPageAdminClient {
  const call = (path: string, method: RoomPageAdminMethod = "GET", body?: BodyInit | object,
    headers?: Record<string, string>, onUploadProgress?: (fraction: number) => void, signal?: AbortSignal) =>
    transport.request(path, { method, body, headers, onUploadProgress, signal });

  const pluginHttp = createRoomPluginAuthorHttp({
    apiBaseUrl: "http://room-page-transport.invalid", roomId, basePath: `/admin/plugins/`, credentialsMode: "transport",
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
      return call(`${url.pathname}${url.search}`, (init?.method ?? "GET") as RoomPageAdminMethod,
        init?.body ?? undefined, headers, undefined, init?.signal ?? undefined);
    }
  });

  return {
    plugins: pluginHttp,
    meetingUrl: options.meetingUrl,
    ...(options.openMeeting ? { openMeeting: options.openMeeting } : {}),
    async read() {
      const response = await call(`/admin`);
      options.onReadResponse?.(response);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async save(patch) {
      const response = await call(`/admin/page`, "PATCH", patch);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async upload(file, expectedRevision) {
      const response = await call(`/admin/page/images?expectedRevision=${expectedRevision}`, "POST", file);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async readImage(id) {
      const response = await call(`/page/images/${encodeURIComponent(id)}`);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.blob();
    },
    async readScenes() {
      const response = await call(`/admin/scene-versions`);
      if (!response.ok) throw new RoomSceneError(response.status);
      return response.json();
    },
    async bindScene(change) {
      const response = await call(`/admin/scene-binding`, "PATCH", change);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string; issues?: string[] } | null;
        throw new RoomSceneError(response.status, body?.error, body?.issues);
      }
      return response.json();
    },
    async uploadScene(file, version, progress, signal) {
      const response = await call(`/admin/scene-versions?${new URLSearchParams({ version })}`, "POST", file,
        { "content-type": "application/zip" }, progress, signal);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string; issues?: string[] } | null;
        throw new RoomSceneError(response.status, body?.error, body?.issues);
      }
      progress(1);
      return response.json();
    },
    async runControl(command) {
      const response = await call(`/admin/controls`, "POST", command);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.status === 204 ? null : response.json();
    },
    async readMonitor() {
      const response = await call(`/monitor`);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async listReadKeys() {
      const response = await call(`/admin/read-keys`);
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async issueReadKey(scopes, expiresInSeconds) {
      const response = await call(`/admin/read-keys`, "POST", { scopes, expiresInSeconds });
      if (!response.ok) throw new RoomPageAdminError(response.status);
      return response.json();
    },
    async revokeReadKey(id) {
      const response = await call(`/admin/read-keys/${encodeURIComponent(id)}`, "DELETE");
      if (!response.ok) throw new RoomPageAdminError(response.status);
    }
  };
}
