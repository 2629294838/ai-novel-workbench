import { useEffect, useState } from "react";
import { studio, type Result } from "../../features/studio/client";
export default function Impact({ p, target, after }: { p: string; target: string; after: string }) {
  const [value, set] = useState<Result<"getImpact">>();
  const [error, fail] = useState("");
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(
      () =>
        studio("getImpact", p, target, after)
          .then((v) => {
            if (alive) {
              set(v);
              fail("");
            }
          })
          .catch((e) => {
            if (alive) fail(e.message);
          }),
      250,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [p, target, after]);
  return (
    <details
      style={{
        maxHeight: "35vh",
        overflow: "auto",
        background: "#fff5e8",
        padding: "6px 18px",
        flex: "none",
        fontSize: 14,
      }}
    >
      <summary>
        返修影响 ·{" "}
        {error ||
          (!value
            ? "核对中…"
            : "原定稿 v" +
              value.revision +
              " · 后续 " +
              value.downstream.length +
              " 章待复核 · 计划 " +
              value.plans.length +
              " 份")}
      </summary>
      {value && (
        <>
          <p>
            首个变化附近 <del>{value.before}</del> → <ins>{value.after}</ins>
          </p>
          <p>后文仅标记复核 {value.downstream.join("、") || "无"}</p>
          <p>
            人物与事项 {value.subjects.join("、") || "无"} 线索 {value.threads.join("、") || "无"}
          </p>
          {value.changes.map((x, i) => (
            <p key={i}>
              {x.title} · {x.was} → {x.retained ? "原句仍在，需核对语境" : "原句变化，需重新取证"}
            </p>
          ))}
          <p>卷总结 {value.summaries.join("、") || "无"}</p>
          <p>只需核对相关计划的衔接 {value.plans.join("、") || "暂无直接关联"}</p>
        </>
      )}
    </details>
  );
}
