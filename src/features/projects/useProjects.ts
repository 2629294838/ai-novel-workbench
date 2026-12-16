import { listProjects, createProject, updateProject, deleteProject } from "../storage/client";
import { useState, useEffect, useCallback, useRef } from "react";
import type { NovelProject } from "./projectTypes";

export function useProjects() {
  const [projects, setProjects] = useState<NovelProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const request = useRef(0);
  const reload = useCallback(async () => {
    const ticket = ++request.current;
    try {
      const list = await listProjects();
      if (ticket !== request.current) return;
      setProjects(list);
      setLoadError("");
    } catch {
      if (ticket === request.current) setLoadError("暂时无法读取本机书库。请检查工作台服务是否启动，连接后重试。");
    } finally {
      if (ticket === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void listProjects().then(list => {
      if (active) setProjects(list);
    }).catch(() => {
      if (active) setLoadError("暂时无法读取本机书库。请检查工作台服务是否启动，连接后重试。");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return { projects, loading, loadError, reload, createProject, updateProject, deleteProject };
}
