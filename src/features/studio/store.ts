import { db } from "#workbench-db";
import { z } from "zod";
import { hashText } from "../../lib/contentHash.ts";

export const id = z.string().min(1).max(256);
export const rev = z.int().nonnegative();
export const line = z.string().trim().max(4000);
export function stamp(input: unknown) {
  return hashText(JSON.stringify(input));
}
export type RecordPort = {
  get: (kind: string, project: string, key: string) => unknown;
  list: (kind: string, project: string) => unknown[];
  put: (kind: string, project: string, key: string, item: unknown) => void;
  remove: (kind: string, project: string, key: string) => void;
};
export const optionalStore = () => (db as unknown as { studio?: RecordPort }).studio;
export function collection<T>(kind: string) {
  const port = () => {
    const s = optionalStore();
    if (!s) throw Error("请升级本机服务后重试。");
    return s;
  };
  return {
    get: (p: string, k = "book") => port().get(kind, p, k) as T | undefined,
    list: (p: string) => port().list(kind, p) as T[],
    save: (p: string, item: T, k = "book") => port().put(kind, p, k, item),
    remove: (p: string, k = "book") => port().remove(kind, p, k),
  };
}
export async function requireBook(p: string) {
  const book = await db.projects.get(id.parse(p));
  if (!book) throw Error("作品已移除。");
  return book;
}
export async function requireVolume(p: string, v: string) {
  await requireBook(p);
  const volume = await db.volumes.get(id.parse(v));
  if (volume?.projectId !== p) throw Error("卷与作品不符。");
  return volume;
}
export function current(actual: number, expected: number) {
  if (rev.parse(expected) !== actual) throw Error("内容已在其他页面变化，请刷新核对。");
}
