import { createServer } from "node:https";
import { readFileSync } from "node:fs";

// The parent alone advances the model. GET only observes an already computed position.
let snapshot: unknown;
let reads = 0;
const server = createServer({ key: readFileSync("tls.key"), cert: readFileSync("cert.pem") }, (req, res) => {
  const scope = JSON.parse(Buffer.from(String(req.headers["x-vrata-scope"]), "base64url").toString());
  if (req.method !== "GET" || req.url !== "/state" || req.headers.authorization !== `Bearer ${readFileSync("model.key", "utf8")}`) {
    res.writeHead(403).end();
    return;
  }
  process.send!({ reads: ++reads, scope });
  if (!snapshot) {
    res.once("close", () => process.send!({ closed: true }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snapshot));
});
process.on("message", value => {
  snapshot = value;
  process.send!({ reads });
});
process.on("disconnect", () => { server.closeAllConnections(); server.close(); });
server.listen(0, "127.0.0.1", () => process.send!(server.address()));
