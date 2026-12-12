import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startPrivateSceneStoreFixture() {
  const files = new Map<string, Buffer>();
  const server = createServer(async (req, res) => {
    const path = req.url!;
    if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 Credential=fixture/")
      && !(req.method === "GET" && path.startsWith("/public-fixture/"))) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "PUT" && req.headers["if-none-match"] === "*") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (files.has(path)) {
        res.writeHead(412).end();
        return;
      }
      files.set(path, Buffer.concat(chunks));
      res.writeHead(200).end();
      return;
    }
    const bytes = files.get(path);
    res.writeHead(req.method === "GET" && bytes ? 200 : 404).end(bytes);
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", ready);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    files, origin,
    env: {
      VRATA_PRIVATE_SCENE_S3_ENDPOINT: origin,
      VRATA_PRIVATE_SCENE_S3_BUCKET: "private-fixture",
      VRATA_PRIVATE_SCENE_S3_ACCESS_KEY: "fixture",
      VRATA_PRIVATE_SCENE_S3_SECRET: randomUUID()
    },
    close: () => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
  };
}
