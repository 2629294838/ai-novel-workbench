import { useState, useEffect, useRef, useCallback } from "react";
export function useStudio<T>(key: string, load: () => Promise<T>) {
  const [loadedKey, loaded] = useState(""),
    [value, setData] = useState<T>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const next = useRef(0);
  const fetcher = useRef(load);
  useEffect(() => {
    fetcher.current = load;
  });
  const act = useCallback(
    async (work: () => Promise<T | void>, note = "") => {
      const ticket = ++next.current;
      setError("");
      setBusy(true);
      setMessage("");
      try {
        const d = await work();
        if (ticket === next.current) {
          if (d !== undefined) {
            loaded(key);
            setData(d as T);
          }
          setMessage(note);
        }
      } catch (e) {
        if (ticket === next.current) setError(e instanceof Error ? e.message : "操作失败，请刷新核对。");
      } finally {
        if (ticket === next.current) setBusy(false);
      }
    },
    [key],
  );
  useEffect(() => {
    void act(() => fetcher.current());
  }, [key, act]);
  return {
    data: loadedKey === key ? value : undefined,
    setData,
    act,
    error,
    busy,
    message,
    reload: () => act(load),
  };
}
