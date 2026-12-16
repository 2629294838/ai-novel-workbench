import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Workspace } from "../apps/service/workspace.ts";
import { Providers } from "../apps/service/providers.ts";
import { Runs } from "../apps/service/runs.ts";
import { commands } from "../src/features/storage/commands.ts";
import { entry } from "../src/features/memory/types.ts";
import { hashText } from "../src/lib/contentHash.ts";
import type { Chapter } from "../src/features/workbench/workbenchTypes.ts";

export async function library(t: TestContext, encoder?: import("../apps/service/localEncoder.ts").Encoder) {
  const dir = await mkdtemp(join(tmpdir(), "anw-memory-"));
  const providers = new Providers(dir);
  await providers.load();
  const workspace = new Workspace(dir, providers, new Runs(providers, () => {}), encoder);
  const books = workspace.books;
  t.after(async () => {
    workspace.stop();
    await workspace.close();
    await rm(dir, { recursive: true, force: true });
  });
  const call = <K extends keyof typeof commands>(name: K, ...args: Parameters<(typeof commands)[K]>) =>
    workspace.run(() => workspace.dispatch(name, args)) as ReturnType<(typeof commands)[K]>;
  const p = (await call("createProject", "渡河")).id;
  const volume = async (title: string) => (await call("createVolume", p, { title, goal: "渡河" })).id;
  const v = await volume("雨夜");
  const write = (content: string, volumeId = v, current?: Chapter, link = "交接") =>
    call("saveChapter", {
      projectId: p,
      targetId: current?.id ?? crypto.randomUUID(),
      title: "河上",
      expectedRevision: current?.revision ?? 0,
      volumeId,
      content,
      contextPackText: "",
      userIdea: "渡河",
      removedSectionIds: [],
      memory: { content: link, sourceHash: hashText(content) },
    });
  const plan = (c: Chapter, pov = "雨生", secret = "") =>
    call("upsertChapterPlan", p, {
      chapterId: c.id,
      volumeId: c.volumeId,
      title: c.title,
      objective: "寻找信件" + secret,
      conflict: "无船",
      mustHappen: ["过河"],
      pointOfView: pov,
      acceptanceCriteria: [],
      endingHook: "雨",
      forbiddenReveals: secret ? [secret] : [],
      status: "ready",
    });
  return { dir, workspace, books, call, p, volume, v, write, plan };
}
export function example(chapter: Chapter, value = "船家") {
  return entry.parse({
    kind: "item",
    subject: "半封信",
    predicate: "持有人",
    value,
    paragraph: "p1",
    quote: chapter.content.split("\n")[0].slice(0, 800),
    sourceType: "chapter",
    sourceId: chapter.id,
    sourceRevision: chapter.revision,
    after: chapter.id,
    reader: chapter.id,
    public: true,
    includeQuote: true,
  });
}
