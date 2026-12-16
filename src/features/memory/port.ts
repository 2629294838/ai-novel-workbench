import { db } from "#workbench-db";
import type { MemoryPort } from "./types.ts";

export const memory = () => (db as unknown as { memory?: MemoryPort }).memory;
export function repository() {
  const port = memory();
  if (!port) throw new Error("请连接本地 SQLite 书库。");
  return port;
}
