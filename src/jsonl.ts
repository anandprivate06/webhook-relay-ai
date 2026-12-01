import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const queues = new Map<string, Promise<void>>();

/**
 * Append one JSON object as a line. Appends to the same file are serialised in-process.
 * Files are created with mode 0600 because they can contain webhook payloads.
 */
export function appendJsonl(path: string, record: unknown): Promise<void> {
  const line = `${JSON.stringify(record)}\n`;
  const prev = queues.get(path) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, { encoding: "utf8", mode: 0o600 });
    });
  queues.set(path, next);
  void next
    .finally(() => {
      if (queues.get(path) === next) queues.delete(path);
    })
    .catch(() => {});
  return next;
}
