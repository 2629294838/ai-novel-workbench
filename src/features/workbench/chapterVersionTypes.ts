export type ChapterVersion = {
  id: string;
  chapterId: string;
  content: string;
  title: string;
  chapterRevision?: number;
  planRevision?: number;
  contentHash?: string;
  reason:
    | "conflict"
    | "finalized"
    | "pre_save"
    | "manual_save"
    | "ai_generation"
    | "rollback"
    | "pre_adoption"
    | "candidate_adoption";
  createdAt: string;
};
