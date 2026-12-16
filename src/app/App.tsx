import { useEffect, useState } from "react";
import { getProject, getActiveVolume, legacyTest } from "../features/storage/client";
import { Link, NavLink, Outlet, useMatch, useParams, useLocation } from "react-router";
import RunningRequests from "./RunningRequests";
import Sidebar from "../components/AppShell/Sidebar";
import MenuButton from "../components/AppShell/MenuButton";
import { BookContext, writingUrl } from "../components/AppShell/book";
import styles from "./App.module.css";

function Workspace({ id }: { id?: string }) {
  const [status, setStatus] = useState<"loading" | "open" | "missing" | "offline">(
    !id || legacyTest ? "open" : "loading",
  );
  const [title, setTitle] = useState("");
  const [volume, setVolume] = useState("");
  const { pathname } = useLocation();
  const studio = /^\/(?:projects\/[^/]+\/(?:continuity|planning|rules|delivery)|settings\/rules|import)\/?$/.test(
    pathname,
  );
  const writing = useMatch("/projects/:projectId/workbench");
  const bookChat = useMatch("/projects/:projectId/assistant");
  const chat = useMatch("/assistant");
  const full = chat || bookChat || writing || studio;
  useEffect(() => {
    if (!id) return;
    let active = true;
    getProject(id)
      .then((project) => {
        if (!active) return;
        if (!legacyTest) setStatus(project ? "open" : "missing");
        if (project) setTitle(project.title);
      })
      .catch(() => {
        if (active && !legacyTest) setStatus("offline");
      });
    return () => {
      active = false;
    };
  }, [id]);
  useEffect(() => {
    if (!id || status !== "open" || /\/(workbench|volumes|planning)\/?$/.test(pathname)) return;
    let active = true;
    getActiveVolume(id)
      .then((v) => {
        if (active) setVolume(v?.title ?? "");
      })
      .catch(() => {
        /* Reading the cover is optional. */
      });
    return () => {
      active = false;
    };
  }, [id, pathname, status]);
  const section = pathname.split("/").filter(Boolean).at(-1);
  const path = "/projects/" + id;
  const plans = section === "chapters" || section === "volumes";
  const facts = section === "memory" || section === "story-control";
  return (
    <BookContext.Provider value={{ title, volume, setVolume }}>
      <div className={styles.layout}>
        <Sidebar />
        <main className={styles.main + (full ? " " + styles.chat : "")}>
          {(!full || status !== "open") && (
            <div className={styles.mobileHeading}>
              <MenuButton />
              <span>{title || "灿梦"}</span>
            </div>
          )}
          {id && status === "open" && (plans || facts) && (
            <nav className={styles.sectionTabs} aria-label={plans ? "卷章规划分区" : "人物与伏笔分区"}>
              {plans ? (
                <>
                  <NavLink to={path + "/volumes"}>卷纲与策划室</NavLink>
                  <Link to={path + "/planning"}>后续计划</Link>
                  <NavLink to={path + "/chapters"}>已有章节</NavLink>
                </>
              ) : (
                <>
                  <Link to={path + "/continuity"}>人物时间线</Link>
                  <Link to={path + "/continuity?view=threads"}>伏笔排期</Link>
                  <Link to={path + "/continuity?view=pending"}>待定与冲突</Link>
                  <NavLink to={path + "/story-control"}>故事事实</NavLink>
                  <NavLink to={path + "/memory"}>原文查证</NavLink>
                </>
              )}
              <Link to={writingUrl(id)}>回到写作</Link>
            </nav>
          )}
          <RunningRequests />
          {status === "open" ? (
            <Outlet />
          ) : status === "loading" ? (
            <p>正在读取本机书库…</p>
          ) : (
            <p role="alert">
              {status === "missing"
                ? "本机书库中没有这部作品。旧版作品可在原浏览器中按需复制。"
                : "无法读取本机书库，请检查服务后重试。"}
              <Link to="/projects">返回我的作品</Link>
            </p>
          )}
        </main>
      </div>
    </BookContext.Provider>
  );
}
export default function App() {
  const { projectId } = useParams();
  return <Workspace key={projectId} id={projectId} />;
}
