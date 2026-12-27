import { SANDBOX_LIMITS } from "./limits.js";

/** Trusted source evaluated only inside QuickJS, before the guest module.
 * No guest object is ever dumped, coerced, or passed to a native host callback.
 * All reflection (including Proxy traps) remains inside the interrupted VM turn.
 */
export const VM_BOOTSTRAP = `(() => {
  "use strict";
  const apply = Reflect.apply, ownKeys = Reflect.ownKeys;
  const descriptor = Object.getOwnPropertyDescriptor, proto = Object.getPrototypeOf;
  const create = Object.create, define = Object.defineProperty, freeze = Object.freeze;
  const hasOwn = Object.prototype.hasOwnProperty;
  const objectProto = Object.prototype, arrayProto = Array.prototype;
  const isArray = Array.isArray, finite = Number.isFinite;
  const stringify = JSON.stringify, parse = JSON.parse;
  const charCodeAt = String.prototype.charCodeAt, StringValue = String;
  const forbiddenText = /[\\p{Cf}\\p{Cc}\\p{Zl}\\p{Zp}]/u, regexExec = RegExp.prototype.exec;
  const nonAscii = /[^\\x00-\\x7f]/;
  const PromiseValue = Promise, promiseReject = Promise.reject;
  const internalErrorProto = typeof InternalError === "function" ? InternalError.prototype : null;
  const syntaxErrorProto = SyntaxError.prototype;
  let failure = "", callbacks = create(null), context;
  let queue = [], requestTimes = [], statusTimes = [], now = 0, nextId = 0;
  let snapshotCalls = null;
  let panelReadyMs = 0, deferredPanel = false, panelReplay = false, panelQueued = false;
  const pending = create(null);
  let pendingCount = 0, requesting = false;

  function fail(code) { if (!failure) failure = code; throw null; }
  function data(d) { return d && apply(hasOwn, d, ["value"]); }
  function append(array, value) { define(array, StringValue(array.length), { __proto__: null, value, writable: true, enumerable: true, configurable: true }); }
  function utf8(s) {
    if (s.length > ${SANDBOX_LIMITS.messageBytes}) fail("message_too_large");
    if (apply(regexExec, nonAscii, [s]) === null) return s.length;
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = apply(charCodeAt, s, [i]);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = apply(charCodeAt, s, [++i]);
        if (!(d >= 0xdc00 && d <= 0xdfff)) fail("invalid_data");
        n += 4;
      } else if (c >= 0xdc00 && c <= 0xdfff) fail("invalid_data");
      else n += c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
      if (n > ${SANDBOX_LIMITS.messageBytes}) fail("message_too_large");
    }
    return n;
  }
  function serialize(value) {
    let out = "", bytes = 0, nodes = 0, ancestors = [];
    function write(fragment) {
      bytes += utf8(fragment);
      if (bytes > ${SANDBOX_LIMITS.messageBytes}) fail("message_too_large");
      out += fragment;
    }
    function string(s) { utf8(s); write(stringify(s)); }
    function visit(v, depth) {
      if (++nodes > ${SANDBOX_LIMITS.dataNodes}) fail("node_limit");
      if (v === null) { write("null"); return; }
      const type = typeof v;
      if (type === "string") { string(v); return; }
      if (type === "boolean") { write(v ? "true" : "false"); return; }
      if (type === "number" && finite(v)) { write(StringValue(v)); return; }
      if (type !== "object") fail("invalid_data");
      if (depth > ${SANDBOX_LIMITS.dataDepth}) fail("nesting_too_deep");
      for (let i = 0; i < ancestors.length; i++) if (ancestors[i] === v) fail("invalid_data");
      const array = isArray(v), p = proto(v);
      if (array ? p !== arrayProto : p !== null && p !== objectProto) fail("invalid_data");
      // Never invoke toJSON, including one installed on a primordial prototype.
      if (descriptor(v, "toJSON") || (p && descriptor(p, "toJSON")) ||
          (array && descriptor(objectProto, "toJSON"))) fail("invalid_data");
      const keys = ownKeys(v);
      if (keys.length > ${SANDBOX_LIMITS.dataNodes}) fail("node_limit");
      append(ancestors, v);
      write(array ? "[" : "{");
      let count = 0;
      let length = 0;
      if (array) {
        const d = descriptor(v, "length");
        if (!data(d) || !finite(d.value) || d.value > ${SANDBOX_LIMITS.dataNodes}) fail("node_limit");
        length = d.value;
        if (keys.length !== length + 1) fail("invalid_data");
      }
      for (let i = 0; i < keys.length; i++) {
        const key = array ? StringValue(i) : keys[i];
        if (array && i === length) break;
        if (typeof key !== "string") fail("invalid_data");
        if (key === "__proto__" || key === "constructor" || key === "prototype") fail("unsafe_key");
        if (++nodes > ${SANDBOX_LIMITS.dataNodes}) fail("node_limit");
        const d = descriptor(v, key);
        if (!data(d) || !d.enumerable) fail("invalid_data");
        if (count++) write(",");
        if (!array) { string(key); write(":"); }
        visit(d.value, depth + 1);
      }
      write(array ? "]" : "}");
      ancestors.length--;
    }
    visit(value, 1);
    return out;
  }
  function trim(times) {
    let result = [];
    for (let i = 0; i < times.length; i++) if (now < times[i] + 1000) append(result, times[i]);
    return result;
  }
  function request(operation, payload, finalPanel = false) {
    if (failure) throw null;
    if (panelQueued) fail("invalid_lifecycle");
    if (requesting) { failure = failure || "invalid_data"; throw null; }
    requesting = true;
    let registered = false, queued = false;
    try {
      if (snapshotCalls !== null) {
        // A paced snapshot can span several Promise continuations. Waiting
        // for older events must never refill this handler's own allowance.
        if (++snapshotCalls > ${SANDBOX_LIMITS.requestsPerSecond}) fail("bridge_rate_limit");
      } else {
        requestTimes = trim(requestTimes);
        if (requestTimes.length >= ${SANDBOX_LIMITS.requestsPerSecond}) fail("bridge_rate_limit");
        append(requestTimes, now);
      }
      if (queue.length >= ${SANDBOX_LIMITS.requestQueueSize} || pendingCount >= ${SANDBOX_LIMITS.requestQueueSize}) fail("bridge_queue_limit");
      const requestId = StringValue(++nextId);
      const json = serialize({ sdkApiVersion: context.version, requestId, operation, payload });
      if (failure) throw null;
      if (!context.allowed[operation]) return apply(promiseReject, PromiseValue, ["capability-denied"]);
      if (operation === "status.set") {
        if (typeof payload.text !== "string" || utf8(payload.text) > ${SANDBOX_LIMITS.statusTextBytes}) fail("invalid_data");
        if (apply(regexExec, forbiddenText, [payload.text]) !== null) fail("invalid_data");
        statusTimes = trim(statusTimes);
        if (statusTimes.length >= ${SANDBOX_LIMITS.statusUpdatesPerSecond}) fail("status_rate_limit");
        append(statusTimes, now);
      }
      if (finalPanel) {
        append(queue, json);
        panelQueued = true;
        return true;
      }
      let resolve, reject;
      // The executor only captures native resolvers. Bookkeeping cannot throw
      // inside it and be silently converted into an already-rejected SDK promise.
      const result = new PromiseValue((yes, no) => { resolve = yes; reject = no; });
      if (typeof resolve !== "function" || typeof reject !== "function") fail("invalid_lifecycle");
      define(pending, requestId, { __proto__: null, value: { resolve, reject }, configurable: true });
      registered = true; pendingCount++;
      append(queue, json); queued = true;
      return result;
    } finally {
      if (registered && !queued) failure = failure || "invalid_data";
      requesting = false;
    }
  }
  function record(fields) {
    const r = create(null);
    for (let i = 0; i < fields.length; i += 2) define(r, fields[i], { __proto__: null, value: fields[i + 1], enumerable: true });
    return freeze(r);
  }
  let facade;
  const snapshots = create(null);
  const versions = new WeakMap(), versionOf = WeakMap.prototype.get, rememberVersion = WeakMap.prototype.set;
  let deliveredSnapshots = 0, deliveredResets = 0, replays = 0;
  function drawSnapshot(slot, event) {
    event.reset = slot.reset;
    freeze(event.version);
    apply(rememberVersion, versions, [event.version, event.channel]);
    // A nested subscription can immediately draw the same cached snapshot.
    // Reserve the reset before entering guest code, even for a synchronous draw.
    slot.reset = false;
    try {
      const result = apply(slot.subscription.callback, undefined, [freeze(event)]);
      deliveredSnapshots |= slot.bit;
      if (event.reset) deliveredResets |= slot.bit;
      return result;
    } catch (error) {
      if (event.reset) slot.reset = true;
      throw error;
    }
  }
  // Registration returns an unsubscribe function, so join async redraws to
  // the enclosing lifecycle even when the caller cannot await the callback.
  async function finishReplay(result) {
    replays++;
    try { await result; }
    catch { failure = failure || "guest_exception"; }
    finally { replays--; }
  }
  return freeze({
    configure(json, capabilitiesJson, version, uiEnabled, sceneEnabled, seriesEnabled, minPublicPeriodMs, sharedJson) {
      const config = freeze(parse(json));
      if (version === "2") {
        const ui = record(["set", (panel, controls) => request("ui.set", { panel, controls }),
          "focus", (panel, name, token) => request("ui.focus", { panel, name, token })]);
        const scene = record(["set", (name, property, value) => request("scene.set", { name, property, value }),
          "setClipPair", (a, first, b, second) => request("scene.setClipPair", [
            { name: a, property: "clip", value: first }, { name: b, property: "clip", value: second }
          ])]);
        const channels = parse(sharedJson);
        const commands = create(null);
        let writable = false;
        for (let i = 0; i < channels.length; i++) {
          const ref = channels[i], allowed = commands[ref.name] = create(null);
          snapshots[ref.name] = { subscription: null, json: null, reset: false, bit: 1 << i,
            single: channels.length === 1, paced: false };
          for (let j = 0; j < ref.commands.length; j++) {
            allowed[ref.commands[j]] = true;
            writable = true;
          }
        }
        context = { version: 2, allowed: record(["ui.set", true, "ui.focus", true, "scene.set", sceneEnabled === "true", "shared.send", writable,
          "scene.setClipPair", sceneEnabled === "true", "series.set", seriesEnabled === "true"]) };
        const fields = uiEnabled === "true" ? ["ui", ui] : [];
        if (channels.length) {
          const shared = ["onSnapshot", (channel, callback) => {
            if (typeof channel !== "string" || typeof callback !== "function") fail("invalid_input");
            if (!apply(hasOwn, snapshots, [channel])) throw "capability-denied";
            const slot = snapshots[channel];
            const previous = slot.subscription;
            const subscription = slot.subscription = { callback };
            try {
              if (slot.json) finishReplay(drawSnapshot(slot, parse(slot.json)));
            } catch (error) {
              if (slot.subscription === subscription) slot.subscription = previous;
              throw error;
            }
            return () => { if (slot.subscription === subscription) slot.subscription = null; };
          }];
          if (writable) {
            shared[2] = "send";
            shared[3] = (channel, name, value, version) => {
              if (typeof channel !== "string" || apply(versionOf, versions, [version]) !== channel)
                return apply(promiseReject, PromiseValue, ["stale-generation"]);
              if (typeof name !== "string" || !commands[channel][name])
                return apply(promiseReject, PromiseValue, ["capability-denied"]);
              return request("shared.send", { channel, name, value, version });
            };
          }
          // Use the bridge clock even when the shared client has no series view.
          append(shared, "turnTimeMs"); append(shared, () => now);
          append(shared, "requestsPerSecond"); append(shared, ${SANDBOX_LIMITS.requestsPerSecond});
          // A redraw can finish with one panel write. The broker still
          // validates it before acknowledging this version to the host.
          if (uiEnabled === "true" && channels.length === 1) {
            append(shared, "redrawPanel"); append(shared, (panel, controls) =>
              panelReplay && snapshotCalls === 0 && request("ui.set", { panel, controls }, true));
          }
          // Opt in to one redraw of the same version if no newer snapshot arrives.
          append(shared, "deferPanel"); append(shared, () => {
            if (now < panelReadyMs) deferredPanel = true;
            return deferredPanel;
          });
          fields[fields.length] = "shared";
          fields[fields.length] = record(shared);
        }
        if (sceneEnabled === "true") { fields[fields.length] = "scene"; fields[fields.length] = scene; }
        if (seriesEnabled === "true") {
          fields[fields.length] = "view";
          // Same monotonic sample as the bridge limiter, fixed until the next turn or reply.
          fields[fields.length] = record(["series", (name, points) => request("series.set", { name, points }),
            "turnTimeMs", () => now, "minPublicPeriodMs", +minPublicPeriodMs]);
        }
        facade = record(["config", config, "sdkApiVersion", 2, "sdk", record(fields)]);
        return;
      }
      const capabilities = parse(capabilitiesJson), allowed = create(null);
      for (let i = 0; i < capabilities.length; i++) define(allowed, capabilities[i], { __proto__: null, value: true });
      context = { version: 1, allowed: freeze(allowed) };
      const seating = record(["claimSelfOnEntry", seatId => request("seating.claimSelfOnEntry", { seatId }),
        "cancelPendingOwnClaim", () => request("seating.cancelPendingOwnClaim", {})]);
      const status = record(["set", text => request("status.set", { text })]);
      const effects = record(["setEnabled", (effectId, enabled) => request("scene.effects.setEnabled", { effectId, enabled })]);
      facade = record(["config", config, "sdk", record(["seating", seating, "status", status, "scene", record(["effects", effects])])]);
    },
    bind(namespace) {
      if (typeof namespace !== "object" || namespace === null) fail("invalid_lifecycle");
      const names = ["init", "onEvent", "dispose"];
      for (let i = 0; i < names.length; i++) {
        const key = names[i];
        const d = descriptor(namespace, key);
        if (d && (!data(d) || typeof d.value !== "function")) fail("invalid_lifecycle");
        define(callbacks, key, { __proto__: null, value: d ? d.value : null });
      }
    },
    begin(timestamp, paced, readyMs, replay) {
      now = timestamp; queue = [];
      if (paced !== undefined) {
        snapshotCalls = paced ? 0 : null;
        panelReplay = paced && replay;
        panelQueued = false;
        panelReadyMs = paced ? readyMs : 0;
        deferredPanel = false;
      }
    },
    invoke(name, json) {
      const fn = callbacks[name];
      const event = name === "onEvent" ? parse(json) : null;
      if (event && event.type === "shared.snapshot") {
        const slot = snapshots[event.channel];
        slot.paced = snapshotCalls !== null;
        slot.json = json;
        slot.reset = slot.reset || event.reset;
        return slot.subscription ? drawSnapshot(slot, event) : undefined;
      }
      if (!fn) return undefined;
      if (name !== "onEvent") return apply(fn, undefined, [facade]);
      if (facade.sdkApiVersion === 2) {
        if (event.type === "shared.outcome" || event.type === "shared.conflict") {
          // A refusal can share the next panel redraw without spending a
          // clip slot. Only a single cached channel has an unambiguous replay.
          const slot = snapshots[event.channel];
          if (event.type === "shared.outcome" && slot.single && slot.paced && slot.subscription) panelReadyMs = Infinity;
          freeze(event.version);
          return apply(fn, undefined, [freeze(event), facade]);
        }
        if (event.type === "ui.action" || event.type === "scene.pick" || event.type === "data.public") return apply(fn, undefined, [freeze(event), facade]);
        if (event.type !== "room.connection") fail("invalid_lifecycle");
        return apply(fn, undefined, [record(["sdkApiVersion", 2, "type", event.type, "state", event.state]), facade]);
      }
      return apply(fn, undefined, [freeze(event), facade]);
    },
    validateReturn(value) {
      if (value !== undefined) { serialize(value); fail("invalid_lifecycle_result"); }
    },
    deliveredSnapshots() { const bits = deliveredSnapshots; deliveredSnapshots = 0; return bits; },
    deferredPanel() { return deferredPanel ? 1 : 0; },
    deliveredResets() { const bits = deliveredResets; deliveredResets = 0; return bits; },
    collect() {
      if (failure) throw null;
      if (replays && !pendingCount) fail("pending_promise");
      if (snapshotCalls !== null && queue.length) {
        // Reserve the entire batch together. The supervisor enforces this
        // same window on receipt, before any effects or continuation.
        const times = trim(requestTimes);
        const drop = times.length + queue.length - ${SANDBOX_LIMITS.requestsPerSecond};
        const release = drop > 0 ? times[drop - 1] + 1000 : now;
        requestTimes = [];
        for (let i = 0; i < times.length; i++) if (release < times[i] + 1000) append(requestTimes, times[i]);
        for (let i = 0; i < queue.length; i++) append(requestTimes, release);
      }
      // Entries are already bounded JSON strings. Count the batch once,
      // without charging the guest for escaping the same JSON a second time.
      let out = "[", bytes = 2;
      for (let i = 0; i < queue.length; i++) {
        bytes += utf8(queue[i]) + (i ? 1 : 0);
        if (bytes > ${SANDBOX_LIMITS.messageBytes}) fail("message_too_large");
        out += (i ? "," : "") + queue[i];
      }
      queue = [];
      return out + "]";
    },
    pending() { return pendingCount; },
    deliver(json) {
      const responses = parse(json), seen = create(null);
      if (!isArray(responses) || !responses.length || responses.length > ${SANDBOX_LIMITS.requestQueueSize}) fail("worker_protocol");
      // Resolve nothing until the entire host batch references distinct live
      // requests. No stale/unknown response can resume a different lifecycle.
      for (let i = 0; i < responses.length; i++) {
        const response = responses[i], id = response.requestId;
        if (typeof id !== "string" || !apply(hasOwn, pending, [id]) || apply(hasOwn, seen, [id])) fail("worker_protocol");
        define(seen, id, { __proto__: null, value: true });
      }
      for (let i = 0; i < responses.length; i++) {
        const response = responses[i], id = response.requestId, deferred = pending[id];
        delete pending[id]; pendingCount--;
        if (response.ok) deferred.resolve(response.result === null ? undefined : response.result);
        else deferred.reject(response.error);
      }
    },
    code() { return failure; },
    exceptionCode(value) {
      // No message/stack/name property reads, String(error), or guest toString.
      if (value !== null && typeof value === "object") {
        const p = proto(value);
        // JSON parser stack checks report SyntaxError in this pinned engine.
        if ((internalErrorProto && p === internalErrorProto) || p === syntaxErrorProto) {
          const d = descriptor(value, "message");
          if (data(d) && typeof d.value === "string" && d.value.length <= 80) {
            // These are untrusted bounded HINTS, never proven failure causes:
            // guest code can construct an InternalError with the same message.
            if (d.value === "out of memory") return "memory_exhausted";
            if (d.value === "stack overflow") return "stack_exhausted";
          }
        }
      }
      return "guest_exception";
    }
  });
})()`;
