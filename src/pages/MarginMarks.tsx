import { useLayoutEffect, useRef, type RefObject } from "react";
import styles from "./MarginMarks.module.css";
// Offsets refer to the textarea value, whose line endings are always LF.
type Mark = { id: string; label: string; title: string; offset: number; number: number };
export function MarginMarks({
  areaRef,
  items,
  onLocate,
}: {
  areaRef: RefObject<HTMLTextAreaElement | null>;
  items: Mark[];
  onLocate: (id: string) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = areaRef.current,
      host = rail.current;
    if (!area || !host) return;
    const active = items
      .map((note, index) => ({ note, button: host.children[index] as HTMLButtonElement }))
      .sort((a, b) => a.note.offset - b.note.offset);
    if (!active.length) return;
    const positions = new Map<HTMLButtonElement, number>();
    const position = () => {
      const box = area.getBoundingClientRect();
      const top = box.top - host.getBoundingClientRect().top;
      let last = -40;
      for (const { button } of active) {
        const y = (positions.get(button) ?? -100) - area.scrollTop;
        button.hidden = y < 0 || y + 28 > box.height;
        if (!button.hidden) {
          last = Math.max(y + top, last + 30);
          button.hidden = last + 28 > Math.min(top + box.height, host.clientHeight);
          button.style.top = last + "px";
        }
      }
    };
    const measure = () => {
      if (!host.clientWidth || !area.clientWidth) return;
      const mirror = document.createElement("div");
      const css = getComputedStyle(area);
      Object.assign(mirror.style, {
        position: "fixed",
        left: "-10000px",
        top: 0,
        visibility: "hidden",
        font: css.font,
        lineHeight: css.lineHeight,
        letterSpacing: css.letterSpacing,
        whiteSpace: "pre-wrap",
        wordBreak: css.wordBreak,
        padding: css.padding,
        tabSize: css.tabSize,
        overflowWrap: "break-word",
        boxSizing: "border-box",
        width: area.clientWidth + "px",
      });
      document.body.appendChild(mirror);
      const original = area.value;
      for (const { note, button } of active) {
        const domStart = note.offset;
        mirror.textContent = original.slice(0, domStart) + "\u200b";
        positions.set(
          button,
          mirror.clientHeight - parseFloat(css.paddingBottom) - parseFloat(css.lineHeight) / 2 - 14,
        );
      }
      mirror.remove();
      position();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(host);
    const container = area.closest("[data-manuscript]");
    area.addEventListener("scroll", position);
    container?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      area.removeEventListener("scroll", position);
      container?.removeEventListener("scroll", position);
    };
  }, [areaRef, items]);
  return (
    <div ref={rail} className={styles.rail} aria-label="页边批注">
      {items.map((item) => (
        <button key={item.id} aria-label={item.label} title={item.title} onClick={() => onLocate(item.id)}>
          {item.number}
        </button>
      ))}
    </div>
  );
}
