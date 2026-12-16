import { useState, useEffect, useCallback } from "react";
import type { AIProviderConfig } from "./aiTypes";
import { getActiveConfig, saveConfig, watchConfig } from "./aiStore";

export function useAIConfig() {
  const [config, setConfig] = useState<AIProviderConfig | undefined>();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let request = 0;
    const fetchLatest = async () => {
      const id = ++request;
      const next = await getActiveConfig();
      if (id === request) {
        setConfig(next);
        setLoading(false);
      }
    };
    void fetchLatest();
    const stop = watchConfig(fetchLatest);
    return () => { request++; stop(); };
  }, []);

  const reload = useCallback(async () => {
    const c = await getActiveConfig();
    setConfig(c);
    setLoading(false);
  }, []);

  return { config, loading, saveConfig, reload };
}
