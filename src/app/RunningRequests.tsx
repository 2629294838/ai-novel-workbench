import {
  runningRequests, liveQuery, cancelRun,
} from "../features/storage/client";
import { useEffect, useState } from "react";
import { Link, useMatch } from "react-router";
import { recoverable } from "../features/production/gatewayRun";
import type { ProductionRun } from "../features/production/productionTypes";
import { labels } from "../shared/gateway";
import styles from "./App.module.css";

export default function RunningRequests() {
  const projectId = useMatch("/projects/:projectId/*")?.params.projectId;
  const records = useMatch("/projects/:projectId/runs");
  const [active, setActive] = useState<ProductionRun[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!projectId) return;
    const subscription = liveQuery(() => runningRequests(projectId)).subscribe(setActive);
    return () => subscription.unsubscribe();
  }, [projectId]);
  if (!projectId || records) return null;
  return active.map(run => run.projectId === projectId && run.kind && recoverable(run) &&
    <div className={styles.activity} key={run.id}>
      <strong>{labels[run.kind]} · 进行中</strong>
      <Link to={`/projects/${projectId}/runs`}>查看生成记录 · 事件 {run.seq ?? 0}</Link>
      <button onClick={() => cancelRun(run).catch(e => setError(e.message))}>停止请求</button>
      {error && <span role="alert">{error}</span>}
    </div>);
}
