import { Link } from "react-router";
import styles from "./SettingsPage.module.css";

export default function SettingsPage() {
  return (
    <div className={styles.page}>
      <h1>设置</h1>
      <p className={styles.intro}>管理工作台的模型连接与本地创作偏好。</p>
      <ul className={styles.list}>
        <li className={styles.item}>
          <Link to="/settings/ai">
            <strong>AI 配置</strong>
            <span>模型、接口地址、上下文窗口与流式生成</span>
          </Link>
          <span className={styles.arrow}>→</span>
        </li>
      </ul>
    </div>
  );
}
