import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

import { canonicalPluginDescriptor } from "@vrata/room-plugin-sdk";

// The standalone fixture can also host the trusted example rules in browser tests.
const model = process.argv[2] ? await import(process.argv[2]) : undefined;
type State = { channel: string; revision: number; epoch: number; payload: unknown; protocolVersion: number; stateVersion: number };
type ChannelState = { snapshot?: State; previous: Map<number, State>; state?: unknown };
const channels = new Map<string, ChannelState>();
let seed: State | undefined;
let inspected: ChannelState | undefined;
type Decision = { actor: string; keyExpiresAtMs: number; command: object; result: State & { status: string; commandId: string } };
type Binding = { generation: bigint; instanceId: string; attempt: number; connection: string; pending: Map<string, () => void>;
  outcomes: Map<string, Decision> };
const bindings = new Map<string, Binding>();
let delayed: (() => void) | undefined;
let fault: string | undefined;
let reads = 0;
let posts = 0;
let actions = 0;
let recovered = 0;
const server = createServer({ key: readFileSync("tls.key"), cert: readFileSync("cert.pem") }, async (req, res) => {
  const scope = JSON.parse(Buffer.from(String(req.headers["x-vrata-scope"]), "base64url").toString());
  if (req.url !== "/state" || req.headers.authorization !== `Bearer ${readFileSync("model.key", "utf8")}`) {
    res.writeHead(403).end();
    return;
  }
  const id = JSON.stringify([scope.tenantId, scope.roomInstance, scope.bindingId, scope.generation]);
  const address = JSON.stringify([id, scope.channel]);
  let channel = channels.get(address);
  if (!channel) {
    const initial = model?.init();
    channel = { snapshot: initial ? { ...seed!, payload: initial.publicView } : seed,
      state: initial?.state, previous: new Map() };
    channels.set(address, channel);
  }
  inspected = channel;
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const command = JSON.parse(body);
    const snapshot = channel.snapshot;
    if (!snapshot || scope.expiresAtMs <= Date.now() || !scope.handler
      || command.protocolVersion !== snapshot.protocolVersion || command.stateVersion !== snapshot.stateVersion) return res.writeHead(403).end();
    const generation = BigInt(scope.handler.generation);
    const { instanceId } = scope.handler;
    const binding = bindings.get(id);
    const key = JSON.stringify([scope.channel, command.epoch, scope.actor, command.commandId]);
    const reply = (value: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (command.kind === "recover") {
      if (!Number.isSafeInteger(command.attempt) || command.attempt < 1 || (binding && (generation < binding.generation
        || (generation === binding.generation && (instanceId !== binding.instanceId || command.attempt <= binding.attempt))))) {
        return res.writeHead(409).end();
      }
      // Rotate the writer and capture the snapshot, outstanding keys and decision without yielding.
      const current: Binding = { generation, instanceId, attempt: command.attempt, connection: randomUUID(),
        pending: binding?.pending ?? new Map(), outcomes: binding?.outcomes ?? new Map() };
      bindings.set(id, current);
      const { protocolVersion, stateVersion, ...view } = snapshot;
      // Room-issued ids are unique across epochs. Never disclose another actor's payload.
      const matches = [...current.outcomes.values()].filter(item => item.result.commandId === command.commandId);
      const known = matches.length === 1 ? matches[0] : undefined;
      const decision = known?.actor === scope.actor && known?.result.channel === scope.channel ? known : undefined;
      if (decision) recovered++;
      const settled = known && !decision ? { commandId: command.commandId,
        digest: createHash("sha256").update(canonicalPluginDescriptor(known.command)).digest("hex") } : undefined;
      return reply({ nonce: command.nonce, protocolVersion, stateVersion, connection: current.connection,
        snapshot: view, pending: [...current.pending.keys()], decision, settled });
    }
    posts++;
    const active = () => binding && bindings.get(id) === binding && scope.connection === binding.connection
      && generation === binding.generation && instanceId === binding.instanceId && scope.expiresAtMs > Date.now();
    if (!binding || !active() || command.channel !== scope.channel) return res.writeHead(403).end();
    const prior = binding.outcomes.get(key);
    const { protocolVersion, stateVersion, ...input } = command;
    if (command.epoch !== snapshot.epoch) {
      // A reset can race the first POST. Record the refusal against the last real view of that epoch.
      const previous = channel.previous.get(command.epoch);
      if (previous && !prior && !binding.pending.has(command.commandId)) {
        const status = previous.revision === command.expectedRevision ? "rejected" : "conflict";
        binding.outcomes.set(key, { actor: scope.actor, keyExpiresAtMs: scope.keyExpiresAtMs, command: input,
          result: { ...previous, status, commandId: command.commandId } });
      }
      return res.writeHead(403).end();
    }
    if (prior) return canonicalPluginDescriptor(prior.command) === canonicalPluginDescriptor(input)
      ? reply(prior.result) : res.writeHead(409).end();
    if (binding.pending.size) return res.writeHead(409).end();
    const admitted = snapshot;
    const decide = (reject = false) => {
      const current = channel.snapshot;
      if (!current) throw Error();
      const retired = current.epoch !== command.epoch;
      const before = retired ? admitted : current;
      let status = command.expectedRevision !== before.revision ? "conflict"
        : retired || reject || command.commandId === "reject" ? "rejected" : "accepted";
      const step = status === "accepted" && model ? model.decide(channel.state, input, { actor: scope.actor }) : undefined;
      if (step) status = step.status;
      if (status === "accepted") {
        channel.state = step?.state;
        channel.snapshot = { ...before, revision: before.revision + 1, payload: step ? step.publicView : Number(before.payload) + 1 };
        actions++;
      }
      const result = { ...(status === "accepted" ? channel.snapshot! : before), commandId: command.commandId, status,
        ...(step?.reason ? { reason: step.reason } : {}) };
      binding.outcomes.set(key, { actor: scope.actor, keyExpiresAtMs: scope.keyExpiresAtMs, command: input, result });
      binding.pending.delete(command.commandId);
      return result;
    };
    const mode = fault;
    fault = undefined;
    if (mode === "before") {
      binding.pending.set(command.commandId, () => decide(true));
      delayed = () => {
        if (active() && binding.pending.has(command.commandId) && !binding.outcomes.has(key)) decide();
      };
      return res.destroy();
    }
    const result = decide();
    if (mode === "after" || command.commandId === "lose-reply") return res.destroy();
    return reply(result);
  }
  if (req.method !== "GET") return res.writeHead(405).end();
  const motion = model?.motion?.();
  process.send!({ reads: ++reads, scope, seq: motion?.sample?.seq, referenceTimeMs: motion?.referenceTimeMs });
  const snapshot = channel.snapshot;
  if (!snapshot) {
    res.once("close", () => process.send!({ closed: true }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(motion ? { ...snapshot, motion } : snapshot));
});
process.on("message", value => {
  if (value === "before" || value === "after") fault = value;
  else if (value === "delayed") delayed?.();
  else if (value === "resolve") {
    for (const binding of bindings.values()) for (const resolve of binding.pending.values()) resolve();
  } else if (value !== "inspect") {
    const next = value ? value as State : undefined;
    if (!inspected) seed = next;
    else {
      const prior = inspected.snapshot;
      if (prior && prior.epoch !== next?.epoch) inspected.previous.set(prior.epoch, prior);
      inspected.snapshot = next;
    }
  }
  process.send!({ reads, posts, actions, recovered, snapshot: inspected ? inspected.snapshot : seed });
});
process.on("disconnect", () => { server.closeAllConnections(); server.close(); });
server.listen(0, "127.0.0.1", () => process.send!(server.address()));
