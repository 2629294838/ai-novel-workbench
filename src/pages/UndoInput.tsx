import { type RefObject, useEffect, useRef, useState } from "react";
import { Icon } from "../components/AppShell/Art";
import s from "./ChapterWorkbenchPage.module.css";

// Use the active textarea's native undo stack, shared with Cmd/Ctrl+Z.
// Adoption and version recovery have separate, confirmed operations.
export default function UndoInput({
  area,
  disabled,
}: {
  area: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const update = (event?: Event) => {
      if (document.activeElement === button.current) return;
      setEnabled(
        !!area.current &&
          document.activeElement === area.current &&
          !area.current.readOnly &&
          ((event instanceof InputEvent && event.inputType !== "historyUndo") ||
            !!document.queryCommandEnabled?.("undo")),
      );
    };
    update();
    document.addEventListener("focusin", update);
    document.addEventListener("input", update);

    return () => {
      document.removeEventListener("focusin", update);
      document.removeEventListener("input", update);
    };
  }, [area]);
  return (
    <button
      ref={button}
      className={s.undo}
      aria-label="撤销输入"
      title="撤销输入 · Ctrl / ⌘ + Z"
      disabled={disabled || !enabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        const input = area.current;
        if (!input || input.readOnly) return;
        input.focus({ preventScroll: true });
        if (document.activeElement === input && document.queryCommandEnabled?.("undo"))
          document.execCommand("undo");
      }}
    >
      <Icon name="undo" />
      撤销
    </button>
  );
}
