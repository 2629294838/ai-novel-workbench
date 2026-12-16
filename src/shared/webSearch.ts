import { z } from "zod";

export const engines = {
  openalex: "OpenAlex · 学术文献（免密钥）",
  bocha: "博查 · 中文网页",
  tavily: "Tavily · 网页",
};
export const engine = z.enum(["openalex", "bocha", "tavily"]);
export type EngineName = z.infer<typeof engine>;
export const keyedEngine = z.enum(["bocha", "tavily"]);
export type KeyedEngine = z.infer<typeof keyedEngine>;
export const credential = z.strictObject({
  key: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .regex(/^[!-~]+$/),
  storage: z.enum(["session", "system"]),
});
export const keyState = z.object({ storage: z.enum(["session", "system", "none"]) });
export type KeyState = z.infer<typeof keyState>;

export const searchQuery = z.strictObject({
  enabled: z.literal(true),
  provider: engine,
  thread: z.string().min(1).max(256),
  project: z.string().min(1).max(256).optional(),
  query: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[^\p{Cc}]+$/u),
});
export type SearchQuery = z.infer<typeof searchQuery>;
export function safeLink(url: string) {
  try {
    const u = new URL(url);
    return /^https?:\/\//i.test(url) && !u.username && !u.password && !/[\p{Cc}\s]/u.test(url);
  } catch {
    return false;
  }
}
export const webResult = z.object({
  title: z.string().min(1).max(180),
  url: z.string().max(2048).refine(safeLink),
  excerpt: z.string().max(600),
  published: z.string().max(40).optional(),
  provider: engine,
  checked: z.iso.datetime(),
});
export type WebResult = z.infer<typeof webResult>;
export const searchResponse = z.object({
  ticket: z.uuid(),
  results: z.array(webResult).max(8),
});
export type SearchResponse = z.infer<typeof searchResponse>;
export const webSelection = z.strictObject({
  ticket: z.uuid(),
  indices: z
    .array(z.int().min(0).max(7))
    .min(1)
    .max(5)
    .refine((v) => new Set(v).size === v.length),
});
export type WebSelection = z.infer<typeof webSelection>;
