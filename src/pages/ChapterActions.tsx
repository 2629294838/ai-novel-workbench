import { type ReactNode, useSyncExternalStore, useRef } from "react";
import { Icon } from "../components/AppShell/Art";
import s from "./ChapterWorkbenchPage.module.css";

const phone = matchMedia("(max-width:760px)");
function subscribe(notify: () => void) {
  phone.addEventListener("change", notify);
  return () => phone.removeEventListener("change", notify);
}

export default function ChapterActions({ children }: { children: ReactNode }) {
  const small = useSyncExternalStore(subscribe, () => phone.matches);
  const dialog = useRef<HTMLDialogElement>(null);
  if (!small) return children;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label="更多章节操作"
        className={s.secondaryBtn}
        onClick={() => dialog.current?.showModal()}
      >
        更多
      </button>
      <dialog
        className={s.more}
        ref={dialog}
        aria-label="更多章节操作"
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <section>
          <header>
            <h3>章节操作</h3>
            <button aria-label="关闭章节操作" className={s.secondaryBtn} onClick={() => dialog.current?.close()}>
              <Icon name="close" />
            </button>
          </header>
          <div
            onClick={(e) => {
              if (e.target instanceof Element && e.target.closest("button:enabled")) dialog.current?.close();
            }}
          >
            {children}
          </div>
        </section>
      </dialog>
    </>
  );
}
