import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, NavLink, useLocation, useParams } from "react-router";
import { Brand, Coast, Icon, type SymbolName } from "./Art";
import { useBook } from "./book";
import s from "./Sidebar.module.css";

function Contents({
  compact = false,
  toggle,
  mobile = false,
}: {
  compact?: boolean;
  toggle: () => void;
  mobile?: boolean;
}) {
  const { projectId: p } = useParams();
  const { title, volume } = useBook();
  const path = p ? "/projects/" + p : "";
  const { pathname } = useLocation();
  const action = mobile ? "关闭导航" : compact ? "展开导航" : "收起导航";
  const link = (to: string, label: string, icon: SymbolName, children?: string[]) => {
    const group = children?.some((x) => pathname === path + "/" + x);
    return (
      <NavLink
        to={to}
        title={label}
        aria-label={label}
        end
        className={({ isActive }) => s.link + (isActive || (group && compact) ? " " + s.active : "")}
      >
        <Icon name={icon} size={18} />
        <span>{label}</span>
      </NavLink>
    );
  };
  return (
    <>
      <div className={s.brand}>
        <Brand />
        <span>灿梦</span>
        <button type="button" title={action} aria-label={action} onClick={toggle}>
          <Icon name={mobile ? "close" : "panel"} size={19} />
        </button>
      </div>
      <div className={s.scroll}>
        <Link to="/projects" aria-label="返回书架" className={s.jacket} title={title || "我的书架"}>
          <Coast />
          <strong>{title || (p ? "当前作品" : "我的书架")}</strong>
          <small>{p ? volume : "灿梦创作工作台"}</small>
        </Link>
        <div className={s.group}>创作空间</div>
        {p ? (
          <>
            {link(path + "/workbench", "章节工作台", "edit")}
            {link(path + "/planning", "卷章规划", "map", ["volumes", "chapters"])}
            <div className={s.sub}>
              <NavLink to={path + "/volumes"}>卷管理</NavLink>
              <NavLink to={path + "/chapters"}>章节列表</NavLink>
            </div>
            {link(path + "/continuity", "人物与伏笔", "users", ["story-control", "memory"])}
            <div className={s.sub}>
              <NavLink to={path + "/story-control"}>故事控制</NavLink>
              <NavLink to={path + "/memory"}>记忆查证</NavLink>
            </div>
            {link(path + "/library", "资料库", "library")}
          </>
        ) : (
          link("/projects", "作品管理", "book")
        )}
        {link(path + "/assistant", "AI 创作助手", "chat")}
        <div className={s.group}>管理与设置</div>
        {link("/settings/ai", "AI 配置", "settings")}
        {link(p ? path + "/rules" : "/settings/rules", "写作规则", "file")}
        {link(p ? path + "/delivery" : "/import", "导入与交付", "folder")}
        {p && link(path + "/runs", "生成记录", "clock")}
      </div>
      {p && <div className={s.foot}>{link("/projects", "作品管理", "book")}</div>}
    </>
  );
}
const wide = matchMedia("(min-width:1051px)");
function subscribe(notify: () => void) {
  wide.addEventListener("change", notify);
  return () => wide.removeEventListener("change", notify);
}
export default function Sidebar() {
  const desktop = useSyncExternalStore(subscribe, () => wide.matches);
  const [compact, set] = useState(() => {
    try {
      return localStorage.getItem("workbench:compact") === "1";
    } catch {
      return false;
    }
  });
  const drawer = useRef<HTMLDialogElement>(null);
  const { key } = useLocation();
  useEffect(() => {
    drawer.current?.close();
  }, [key]);
  return desktop ? (
    <nav aria-label="主导航" data-compact={compact} className={s.sidebar}>
      <Contents
        compact={compact}
        toggle={() => {
          set(!compact);
          try {
            localStorage.setItem("workbench:compact", compact ? "0" : "1");
          } catch {
            /* optional preference */
          }
        }}
      />
    </nav>
  ) : (
    <dialog
      ref={drawer}
      className={s.drawer}
      id="book-menu"
      aria-label="作品导航"
      onClick={(e) => {
        if (e.target === e.currentTarget) drawer.current?.close();
      }}
    >
      <nav aria-label="主导航" className={s.sidebar}>
        <Contents mobile toggle={() => drawer.current?.close()} />
      </nav>
    </dialog>
  );
}
