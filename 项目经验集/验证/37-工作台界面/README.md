# 工作台界面实测图

2026-12-16 · 参见[改动范围与前后对照](../../文档/37-创作工作台界面实现.md)。截图来自运行中的 React 应用。测试使用隔离书库和模拟写作接口，书名、正文、人物、意见和 `HIDDEN_KEY` 均为测试样例。截图里的时间戳随测试时间变化。

| 操作 | 桌面 | 窄屏或相关状态 |
|---|---|---|
| 开始写作 | [章首](06-writing.png) · [向下滚动](12-scrolled.png) · [专注](18-focus.png) | [手机正文](08-writing-mobile.png) |
| 切换工作区 | [按章名查找](07-chapters.png) | [作品导航](09-drawer-mobile.png) |
| 准备生成 | [章计划](13-plan.png) | [取材](19-context.png) |
| 核对原句 | [页边与意见](14-review.png) | [底部审稿面板](15-review-mobile.png) |
| 局部精修 | [修改对比](16-compare.png) | [手机对比](17-compare-mobile.png) |
| 卷章规划 | [提案和起止衔接](01-planning-1470.png) | [手机规划](01-planning-390.png) |
| 人物与伏笔 | [时间线与关系](10-timeline.png) · [排期](02-continuity-1470.png) | [手机排期](02-continuity-390.png) |
| 写作规则 | [规则与预览](03-rules-1470.png) | [手机规则](03-rules-390.png) |
| 长文导入 | [粘贴与文件](11-import.png) · [原文核对](04-import-1470.png) | [手机核对](04-import-390.png) |
| 审校与交付 | [范围与章节](05-delivery-1470.png) | [手机审校](05-delivery-390.png) |

## 重新生成

在项目根目录运行。四组脚本各自启动测试服务，输出到新的临时目录，不会改写这组存档。

~~~sh
shots="$(mktemp -d)"
UI_SHOTS="$shots" npm run test:ui
STUDIO_SHOTS="$shots" npm run test:studio
REVIEW_SHOTS="$shots/review" npm run test:review
REFINE_SHOTS="$shots/refine" npm run test:refine
echo "$shots"
~~~

`test:studio` 生成 01～05 两种宽度，`test:ui` 生成 06～12。存档 13、14、15、18、19 分别取自 `review` 中的 01、04、05、03、02。16、17 取自 `refine` 的两张 03 修改对比图。
