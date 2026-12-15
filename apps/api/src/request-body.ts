import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";

export function parseBody<T>(request: IncomingMessage): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 64 * 1024) {
        reject(new Error("payload_too_large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (chunks.length === 0) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

export function readRequestBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        reject(new Error("payload_too_large"));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

// Unlike readRequestBuffer, let an HTTP upload handler return 408/413 before closing
// the connection. Stop accumulating data as soon as the budget is exceeded.
export function readBoundedUpload(request: Readable, maxBytes: number, timeoutMs: number,
  failure: (status: 400 | 408 | 413) => Error): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail(408), timeoutMs);
    function stop() {
      clearTimeout(timer);
      request.off("data", data).off("end", end);
    }
    function fail(status: 400 | 408 | 413) {
      stop();
      request.pause();
      reject(failure(status));
    }
    function data(chunk: Buffer) {
      size += chunk.length;
      if (size > maxBytes) fail(413);
      else chunks.push(chunk);
    }
    function end() {
      stop();
      request.off("error", close).off("close", close);
      resolve(Buffer.concat(chunks, size));
    }
    function close() {
      request.off("error", close).off("close", close);
      fail(400);
    }
    request.on("data", data).once("end", end).once("error", close).once("close", close);
  });
}
