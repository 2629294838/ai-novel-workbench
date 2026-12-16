export type NovelProject = {
  id: string;
  version: number;
  title: string;
  description: string;
  genre?: string;
  activeVolumeId?: string;
  importIssues?: string[];
  createdAt: string;
  updatedAt: string;
};
