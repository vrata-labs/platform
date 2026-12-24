import { parseRoomPluginDataValue } from "@vrata/room-plugin-sdk";
import { boundedRoomPluginBody } from "./http.js";
import type { PublicInput } from "./runtime-dto.js";

/** Runs only in the trusted reader. Fetch enforces CORS before exposing the stream. */
export async function readPublicInput(input: PublicInput, signal: AbortSignal, request = fetch) {
  const response = await request(input.url, {
    method: "GET", credentials: "omit", mode: "cors", redirect: "error", cache: "no-store",
    referrer: "", referrerPolicy: "no-referrer", signal
  });
  if (response.type !== "cors" || response.redirected || response.url !== input.url || response.status !== 200
    || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("invalid-public-response");
  }
  const bytes = await boundedRoomPluginBody(response, input.maxBytes);
  signal.throwIfAborted();
  return parseRoomPluginDataValue(input.schema, bytes, { maxBytes: input.maxBytes });
}
