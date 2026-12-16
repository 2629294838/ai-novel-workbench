import { useEffect, useRef, useState } from "react";
import { useBlocker } from "react-router";
import type { EditStamp } from "../../domain/writingRules";
import { generateId } from "../../lib/id";

type Writer = (stamp: EditStamp) => Promise<number>;
type State = "idle" | "pending" | "saved" | "error";

export function useEditorWrites() {
  const [sessionId] = useState(generateId);
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState("");
  const revision = useRef(0);
  const [savedRevision,setSavedRevision]=useState(0);
  const sequence = useRef(0);
  const failed = useRef(false);
  const retry = useRef<Writer | undefined>(undefined);
  const queue = useRef(Promise.resolve());

  function reset(base = 0) {
    retry.current = undefined;
    revision.current = base;
    setSavedRevision(base);
    failed.current = false;
    setState("idle");
    setError("");
  }

  function enqueue(write: Writer) {
    const ticket = ++sequence.current;
    setState("pending");
    queue.current = queue.current.then(async () => {
      if (ticket !== sequence.current) return;
      const stamp = { sessionId, sequence: ticket, revision: revision.current };
      try {
        revision.current = await write(stamp);
        setSavedRevision(revision.current);
        retry.current = undefined;
        failed.current = false;
        setError("");
        if (sequence.current === ticket) setState("saved");
      } catch (error) {
        retry.current = () => write(stamp);
        failed.current = true;
        setError(error instanceof Error ? error.message : "写入失败，请另存本页文字。");
        setState("error");
      }
    });
  }

  async function flush() {
    let pending;
    do {
      pending = queue.current;
      await pending;
    } while (pending !== queue.current);
    if (failed.current) throw new Error("存在未保存的修改，请先另存并核对冲突。");
    return revision.current;
  }
  return { enqueue, reset, flush, savedRevision, state, error, retry: () => { if (retry.current) enqueue(retry.current); } };
}

export function useWritingNavigation(draft: State, candidate: State, committing: boolean) {
  const error = draft === "error" || candidate === "error";
  const busy = draft === "pending" || candidate === "pending" || committing;
  const blocker = useBlocker(busy || error);
  useEffect(() => {
    if (blocker.state !== "blocked" || busy) return;
    if (!error || window.confirm("存在保存失败或冲突，请确认已另存。仍要离开吗？")) blocker.proceed();
    else blocker.reset();
  }, [blocker, busy, error]);
  useEffect(() => {
    if (!busy && !error) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy, error]);
}
