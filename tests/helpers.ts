import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  /** Queue of responses; the last one repeats. */
  respond: (r: { status: number; body?: unknown; headers?: Record<string, string> }[]) => void;
  close: () => Promise<void>;
}

/** A local HTTP server on 127.0.0.1 that records every request. */
export async function startMockServer(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  let queue: { status: number; body?: unknown; headers?: Record<string, string> }[] = [
    { status: 200, body: "ok" },
  ];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: unknown;
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        json,
      });
      const r =
        queue.length > 1
          ? (queue.shift() as (typeof queue)[number])
          : (queue[0] as (typeof queue)[number]);
      const payload = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {});
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    respond: (r) => {
      queue = [...r];
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export async function tempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "whr-test-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function readJsonl(path: string): Promise<unknown[]> {
  try {
    const text = await readFile(path, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

export const noSleep = async () => {};

export function captureLogs(): { lines: string[]; write: (l: string) => void; text: () => string } {
  const lines: string[] = [];
  return { lines, write: (l) => lines.push(l), text: () => lines.join("\n") };
}

/** POST to a running relay. */
export async function post(
  base: string,
  path: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}
