import { mount } from "./room-page-admin-v1.js";

const roomId = document.querySelector('meta[name="cabinet-room-id"]').content;
function request(targetRoom, path, init = {}) {
  const headers = { ...(init.headers ?? {}), "x-cabinet-request": "room-pages-v1" };
  for (const name of Object.keys(headers)) if (name.toLowerCase() === "authorization") delete headers[name];
  const raw = typeof init.body === "string" || init.body instanceof Blob || init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body);
  const body = init.body && !raw ? JSON.stringify(init.body) : init.body;
  if (init.body && !raw && !headers["content-type"]) headers["content-type"] = "application/json";
  const url = `/cabinet/rooms/${encodeURIComponent(targetRoom)}/page-api${path}`;
  if (!init.onUploadProgress) {
    return fetch(url, { method: init.method ?? "GET", headers, body, credentials: "same-origin", cache: "no-store",
      redirect: "error", signal: init.signal });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    if (init.signal?.aborted) return reject(init.signal.reason);
    init.signal?.addEventListener("abort", abort, { once: true });
    xhr.addEventListener("loadend", () => init.signal?.removeEventListener("abort", abort));
    xhr.open(init.method ?? "POST", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => { if (event.lengthComputable && event.total) init.onUploadProgress(event.loaded / event.total); };
    xhr.upload.onload = () => init.onUploadProgress(1);
    xhr.onload = () => resolve(new Response(xhr.responseText || null, { status: xhr.status,
      headers: { "content-type": xhr.getResponseHeader("content-type") ?? "application/json" } }));
    xhr.onerror = xhr.ontimeout = () => reject(new Error("cabinet_request_failed"));
    xhr.onabort = () => reject(init.signal?.reason);
    xhr.send(body);
  });
}
const panels = new Map();
function unmountPanel(selector) {
  panels.get(selector)?.unmount();
  panels.delete(selector);
}
function mountPanel(selector, targetRoom) {
  unmountPanel(selector);
  const panel = mount(document.querySelector(selector), { roomId: targetRoom, locale: "en",
    client: { request: (path, init) => request(targetRoom, path, init) }, navigate(target) {
    // The query only lets the test observe what the panel reported; a real cabinet chooses its own route.
    const managed = new URLSearchParams({ managed: String(target.managed) });
    location.assign(`/cabinet/rooms/${encodeURIComponent(target.roomId)}/${target.target === "about" ? "about" : "enter"}?${managed}`);
  } });
  panels.set(selector, panel);
  return panel;
}
window.cabinet = {
  mountSecond: (targetRoom = roomId) => mountPanel("#secondary-panel", targetRoom),
  unmountPrimary: () => unmountPanel("#room-panel"),
  unmount() { for (const selector of panels.keys()) unmountPanel(selector); }
};
mountPanel("#room-panel", roomId);
document.querySelector("#mount-second").addEventListener("click", () => window.cabinet.mountSecond());
document.querySelector("#unmount-panel").addEventListener("click", () => window.cabinet.unmount());
