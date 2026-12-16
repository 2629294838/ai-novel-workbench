import { Icon } from "./Art";
import s from "./Sidebar.module.css";
export default function MenuButton() {
  return (
    <button
      type="button"
      aria-label="打开导航"
      aria-haspopup="dialog"
      aria-controls="book-menu"
      className={s.trigger}
      onClick={() => document.querySelector<HTMLDialogElement>("#book-menu")?.showModal()}
    >
      <Icon name="menu" size={20} />
    </button>
  );
}
