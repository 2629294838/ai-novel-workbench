import { createBrowserRouter, Navigate } from "react-router";
import App from "./App";
import NotFoundPage from "../components/AppShell/NotFoundPage";

// Lazy-loaded pages
import ProjectListPage from "../pages/ProjectListPage";
import DocumentLibraryPage from "../pages/DocumentLibraryPage";
import ChapterListPage from "../pages/ChapterListPage";
import GenerationRunsPage from "../pages/GenerationRunsPage";
import SettingsPage from "../pages/SettingsPage";
import AISettingsPage from "../pages/AISettingsPage";
import MemoryPage from "../pages/MemoryPage";
import StoryControlPage from "../pages/StoryControlPage";

const assistant = async () => ({ Component: (await import("../pages/AssistantPage")).default });

export const router = createBrowserRouter([
  {
    path: "/",
    Component: App,
    hydrateFallbackElement: <div role="status">正在打开工作台…</div>,
    children: [
      { index: true, element: <Navigate to="/projects" replace /> },
      { path: "assistant", lazy: assistant },
      { path: "import", lazy:async()=>({Component:(await import("../pages/studio/ImportPage")).default}) },
      { path: "projects", Component: ProjectListPage },
      {
        path: "projects/:projectId",
        children: [
          { path: "assistant", lazy: assistant },
          { path: "volumes", lazy: async () => ({ Component: (await import("../pages/VolumePage")).default }) },
          { path: "library", Component: DocumentLibraryPage },
          { path: "rules", lazy:async()=>({Component:(await import("../pages/studio/RulesPage")).default}) },
          { path: "delivery", lazy:async()=>({Component:(await import("../pages/studio/DeliveryPage")).default}) },
          { path: "continuity", lazy: async () => ({ Component: (await import("../pages/studio/ContinuityPage")).default }) },
          { path: "planning", lazy: async () => ({ Component: (await import("../pages/studio/PlanningPage")).default }) },
          { path: "workbench", lazy: async () => ({ Component: (await import("../pages/ChapterWorkbenchPage")).default }) },
          { path: "chapters", Component: ChapterListPage },
          { path: "memory", Component: MemoryPage },
          { path: "story-control", Component: StoryControlPage },
          { path: "runs", Component: GenerationRunsPage },
        ],
      },
      { path: "settings/rules", lazy:async()=>({Component:(await import("../pages/studio/RulesPage")).default}) },
      { path: "settings", Component: SettingsPage },
      { path: "settings/ai", Component: AISettingsPage },
      { path: "*", Component: NotFoundPage },
    ],
  },
]);
