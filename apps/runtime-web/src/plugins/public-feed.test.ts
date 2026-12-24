import assert from "node:assert/strict";
import test from "node:test";
import { ROOM_PLUGIN_LIMITS } from "@vrata/room-plugin-sdk";
import { publicFeed } from "./public-feed.js";
import { readPublicInput } from "./public-fetch.js";
import type { PublicInput } from "./runtime-dto.js";
import type { PublicEvent } from "./ui-protocol.js";

const feed: PublicInput = { logicalName: "prices", catalogId: "market", protocolVersion: 1, targetFingerprint: "a".repeat(64),
  url: "https://market.example.org/prices", periodMs: 1000, maxBytes: 16,
  schema: { type: "array", minItems: 1, maxItems: 3, items: { type: "number", minimum: 0, maximum: 100 } } };

test("reader enforces exact credentialless CORS JSON, schema and the decoded stream budget", async () => {
  const abort = new AbortController();
  function read(body: BodyInit, options: { type?: string; url?: string; redirected?: boolean } = {}, mime = "application/json") {
    return readPublicInput(feed, abort.signal, async (url, init) => {
      assert.equal(url, feed.url);
      assert.deepEqual(init, { signal: abort.signal, method: "GET", credentials: "omit", referrer: "", referrerPolicy: "no-referrer",
        redirect: "error", mode: "cors", cache: "no-store" });
      return Object.defineProperties(new Response(body, { headers: { "Content-Type": mime } }), {
        type: { value: options.type ?? "cors" }, url: { value: options.url ?? feed.url }, redirected: { value: !!options.redirected }
      });
    });
  }
  assert.deepEqual(await read("[2,4]"), [2, 4]);
  for (const options of [{ type: "opaque" }, { type: "basic" }, { url: feed.url + "?other" }, { redirected: true }])
    await assert.rejects(read("[2]", options));
  await assert.rejects(read("[2]", {}, "text/html"));
  for (const body of ["[101]", "[]", "[1,2,3,4]", "[true]", "[1", new Uint8Array([0xff])]) await assert.rejects(read(body));
  let cancelled = false;
  await assert.rejects(read(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("[2]")); c.enqueue(new Uint8Array(feed.maxBytes).fill(32)); },
    cancel() { cancelled = true; }
  })));
  assert.ok(cancelled);
});

test("withdrawal before the reader acknowledges fetch preserves a full polling interval", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const abort = new AbortController();
  const starts: number[] = [];
  const consent = publicFeed(feed, abort.signal, () => ROOM_PLUGIN_LIMITS.bindingLeaseMs, () => {}, () => ({
    onmessage: null, onerror: null, terminate() {},
    postMessage(data: unknown) { if (data) starts.push(Date.now()); }
  }), Date.now);
  consent(true);
  t.mock.timers.tick(0);
  t.mock.timers.tick(feed.periodMs - 1);
  consent(false);
  consent(true);
  t.mock.timers.tick(1);
  assert.deepEqual(starts, [0]);
  t.mock.timers.tick(feed.periodMs - 1);
  assert.deepEqual(starts, [0, 2 * feed.periodMs - 1]);
  abort.abort();
});

test("host consent gates periodic reads; timeout, withdrawal and late responses cannot refresh stale data", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const tick = (ms: number) => t.mock.timers.tick(ms);
  const abort = new AbortController();
  const requests: Array<[number, string]> = [], events: PublicEvent[] = [];
  let terminated = 0, admitted = true;
  let reply!: (data: unknown) => void, attached!: () => boolean;
  const consent = publicFeed(feed, abort.signal, () => admitted ? ROOM_PLUGIN_LIMITS.bindingLeaseMs : 0,
    (event, current) => { events.push(event); attached = current; }, () => {
      const reader = {
        onmessage: null as Worker["onmessage"], onerror: null, terminate() { terminated++; },
        postMessage(message: { input: PublicInput } | null) {
          if (!message) return;
          const receive = reader.onmessage!;
          reply = data => receive.call(reader as unknown as Worker, { data } as MessageEvent);
          requests.push([Date.now(), message.input.url]);
          reply({ started: true });
        }
      };
      return reader;
    }, Date.now);
  tick(1000);
  assert.deepEqual(requests, []);
  consent(true); tick(0);
  reply({ stale: false, value: [1, 2] });
  assert.deepEqual({ ...events[0] }, { sdkApiVersion: 2, type: "data.public", input: "prices", stale: false, value: [1, 2] });
  const fresh = attached;
  consent(false); consent(true); consent(true);
  assert.equal(fresh(), false);
  tick(999);
  assert.deepEqual(requests, [[1000, feed.url]]);
  tick(1);
  reply({ stale: true });
  assert.equal(events.at(-1)?.stale, true);
  tick(1000);
  const late = reply;
  tick(ROOM_PLUGIN_LIMITS.bindingLeaseMs);
  assert.equal(terminated, 2);
  assert.equal(events.length, 4);
  late({ stale: false, value: [99] });
  assert.equal(events.length, 4);
  tick(1);
  assert.deepEqual(requests.slice(0, 3), [[1000, feed.url], [2000, feed.url], [3000, feed.url]]);
  assert.equal(requests.length, 4);
  admitted = false;
  reply({ stale: false, value: [99] });
  assert.equal(events.at(-1)?.stale, true);
  tick(1000);
  assert.equal(requests.length, 4);
  const count = events.length;
  abort.abort();
  consent(true); tick(10000);
  assert.equal(terminated, 3);
  assert.equal(requests.length, 4);
  assert.equal(events.length, count);
});
