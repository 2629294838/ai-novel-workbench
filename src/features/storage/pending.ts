import type { commands } from "./commands";

const prefix = "novel.pending.v1.";
type Pending = { name: "saveDraft"; args: Parameters<typeof commands.saveDraft> } |
  { name: "saveCandidateEdit"; args: Parameters<typeof commands.saveCandidateEdit> };
export type PendingEdit = Pending & { time: number; key: string };

export function pendingEdits(): PendingEdit[] {
  try {
    return Object.keys(localStorage).filter(k => k.startsWith(prefix)).flatMap(key => {
      try {
        const data = JSON.parse(localStorage.getItem(key)!);
        if (data.key === key && ["saveDraft", "saveCandidateEdit"].includes(data.name) && Array.isArray(data.args))
          return [data as PendingEdit];
      } catch { /* Keep unreadable entries for manual recovery. */ }
      return [];
    });
  } catch { return []; }
}
export function discard(edit: PendingEdit) {
  if (edit.key.startsWith(prefix) && localStorage.getItem(edit.key) === JSON.stringify(edit))
    localStorage.removeItem(edit.key);
}

// A separate slot per editor session avoids overwriting another tab's draft.
// Retrying only edits a draft and reuses its original sequence and base revision.
export async function withLocalCopy<T>(edit: Pending, commit: () => Promise<T>) {
  const stamp = edit.name === "saveDraft" ? edit.args[2] : edit.args[3];
  const key = prefix + edit.name + "." + stamp.sessionId;
  const item = { ...edit, key, time: Date.now() };
  let copied = false;
  try { localStorage.setItem(key, JSON.stringify(item)); copied = true; }
  catch { /* Still try the primary store if local storage is unavailable. */ }
  let result: T;
  try { result = await commit(); }
  catch (error) {
    const reason = error instanceof Error ? error.message : "写入失败。";
    throw new Error(copied ? "待同步，已在本浏览器保留副本，可在「我的作品」重试。" + reason :
      "本机与浏览器均未确认保存，请立即另存文字。" + reason, { cause: error });
  }
  if (copied) {
    try { discard(item); } catch { /* A later retry is idempotent. */ }
  }
  return result;
}
