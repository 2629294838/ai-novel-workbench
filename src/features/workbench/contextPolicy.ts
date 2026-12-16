export type ChapterMemoryPointer = {
  volumeId?: string;
  volumeNumber: number;
  memoryDocumentId?: string;
};

export function extractKeywords(text: string): string[] {
  return [...new Set(
    text
      .split(/[\s\p{P}\p{S}]+/u)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2)
  )];
}

export function calculateContextTokenBudget(
  contextWindow: number,
  reservedOutputTokens?: number,
  promptOverheadTokens?: number
): number {
  const reserved =
    reservedOutputTokens ?? Math.min(6000, Math.floor(contextWindow * 0.25));
  const overhead =
    promptOverheadTokens ?? Math.min(1500, Math.floor(contextWindow * 0.1));
  return Math.max(0, Math.floor(contextWindow * 0.9) - reserved - overhead);
}

export function selectRecentMemoryIds(
  chapters: ChapterMemoryPointer[],
  volumeId: string | undefined,
  limit = 3,
  asOfVolumeNumber?: number
): Set<string> {
  return new Set(
    chapters
      .filter(
        (chapter) =>
          chapter.volumeId === volumeId &&
          chapter.memoryDocumentId &&
          (asOfVolumeNumber === undefined || chapter.volumeNumber < asOfVolumeNumber)
      )
      .sort((left, right) => right.volumeNumber - left.volumeNumber)
      .slice(0, limit)
      .flatMap((chapter) => (chapter.memoryDocumentId ? [chapter.memoryDocumentId] : []))
  );
}
