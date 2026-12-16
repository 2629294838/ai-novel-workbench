import {
  listVolumes, getActiveVolume,
} from "../storage/client";
import { useState, useEffect, useCallback } from "react";
import type { Volume } from "./workbenchTypes";

export function useVolumes(projectId: string | undefined) {
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [activeVolume, setActive] = useState<Volume | undefined>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    Promise.all([
      listVolumes(projectId),
      getActiveVolume(projectId),
    ]).then(([list, active]) => {
      if (!cancelled) {
        setVolumes(list);
        setActive(active);
        setLoading(false);
      }
    }).catch(() => {
      if (!cancelled) {
        setError("未能读取卷信息，请重新连接。");
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [projectId]);

  const reload = useCallback(async () => {
    if (!projectId) return;
    setError("");
    const [list, active] = await Promise.all([
      listVolumes(projectId),
      getActiveVolume(projectId),
    ]);
    setVolumes(list);
    setActive(active);
    setLoading(false);
  }, [projectId]);

  return { volumes, activeVolume, loading, reload, error };
}
