import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import s from "./ChapterWorkbenchPage.module.css";

// The title scrolls with the textarea's top padding. It never becomes part of
// the saved text or of the UTF-16 offsets used by the review and editing tools.
export default function ManuscriptHeading({
  area,
  children,
}: {
  area: RefObject<HTMLTextAreaElement | null>;
  children: ReactNode;
}) {
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const field = area.current;
    const el = heading.current;
    if (!field || !el) return;
    const scroll = () => {
      el.style.transform = "translateY(" + -Math.max(0, field.scrollTop) + "px)";
    };
    const measure = () => {
      field.style.setProperty("--heading-height", el.offsetHeight + "px");
      scroll();
    };
    // Mouse wheels over the title should also scroll the manuscript.
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || !e.deltaY) return;
      const start = field.scrollTop;
      field.scrollTop += e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? field.clientHeight : 1);
      if (start !== field.scrollTop) e.preventDefault();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    el.addEventListener("wheel", wheel, { passive: false });
    field.addEventListener("scroll", scroll);
    return () => {
      observer.disconnect();
      el.removeEventListener("wheel", wheel);
      field.removeEventListener("scroll", scroll);
    };
  }, [area]);
  return (
    <div
      ref={heading}
      className={s.chapterHeading}
      onFocus={() => {
        area.current?.scrollTo({ top: 0 });
      }}
    >
      {children}
    </div>
  );
}
