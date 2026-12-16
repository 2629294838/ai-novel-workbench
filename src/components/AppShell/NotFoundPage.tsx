import { Link } from "react-router";
import styles from "./NotFoundPage.module.css";

export default function NotFoundPage() {
  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <h1>404</h1>
      <p>页面不存在</p>
      <Link to="/projects">返回作品列表</Link>
      </div>
    </div>
  );
}
