import { createServer } from "node:https";
import { readFileSync } from "node:fs";

import { canonicalPluginDescriptor } from "@vrata/room-plugin-sdk";

type State = { revision: number; epoch: number; payload: number; protocolVersion: number; stateVersion: number };
let snapshot: State | undefined;
const outcomes = new Map<string, { bytes: string; result: State & { status: string; commandId: string } }>();
let reads = 0;
let posts = 0;
const server = createServer({ key: readFileSync("tls.key"), cert: readFileSync("cert.pem") }, async (req, res) => {
  const scope = JSON.parse(Buffer.from(String(req.headers["x-vrata-scope"]), "base64url").toString());
  if (req.url !== "/state" || req.headers.authorization !== `Bearer ${readFileSync("model.key", "utf8")}`) {
    res.writeHead(403).end();
    return;
  }
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const command = JSON.parse(body);
    posts++;
    if (!snapshot || scope.expiresAtMs <= Date.now() || scope.handler?.generation !== "7"
      || command.protocolVersion !== snapshot.protocolVersion || command.stateVersion !== snapshot.stateVersion
      || command.epoch !== snapshot.epoch || command.channel !== scope.channel) return res.writeHead(403).end();
    const key = JSON.stringify([scope.tenantId, scope.roomInstance, scope.bindingId, scope.generation,
      scope.channel, command.epoch, scope.actor, command.commandId]);
    const bytes = canonicalPluginDescriptor(command);
    const prior = outcomes.get(key);
    if (prior && prior.bytes !== bytes) return res.writeHead(409).end();
    if (!prior) {
      // One synchronous decision and commit, including conflicts. Drop the reply only afterwards.
      const status = command.expectedRevision !== snapshot.revision ? "conflict"
        : command.commandId === "reject" ? "rejected" : "accepted";
      if (status === "accepted") snapshot = { ...snapshot, revision: snapshot.revision + 1, payload: snapshot.payload + 1 };
      outcomes.set(key, { bytes, result: { ...snapshot, commandId: command.commandId, status } });
      if (command.commandId === "lose-reply") return res.destroy();
    }
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(outcomes.get(key)!.result));
  }
  if (req.method !== "GET") return res.writeHead(405).end();
  process.send!({ reads: ++reads, scope });
  if (!snapshot) {
    res.once("close", () => process.send!({ closed: true }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snapshot));
});
process.on("message", value => {
  if (value !== "inspect") snapshot = value as State;
  process.send!({ reads, posts, snapshot });
});
process.on("disconnect", () => { server.closeAllConnections(); server.close(); });
server.listen(0, "127.0.0.1", () => process.send!(server.address()));
