import { z } from "zod";

export const RetrievalPlanSchema = z.object({
  neededTypes: z.array(z.string().min(1)).default([]),
  keywords: z.array(z.string().min(1)).default([]),
  reasons: z.array(z.string().min(1)).default([]),
  mustInclude: z.array(z.string().min(1)).default([]),
  avoid: z.array(z.string().min(1)).default([]),
});

export type RetrievalPlan = z.infer<typeof RetrievalPlanSchema>;

export const VolumePlanningDraftSchema = z.object({
  goal: z.string().default(""),
  settingScope: z.string().default(""),
  timeScope: z.string().default(""),
  mainConflict: z.string().default(""),
  keyCharacters: z.array(z.string().min(1)).default([]),
  keyLocations: z.array(z.string().min(1)).default([]),
  outline: z.string().default(""),
  openQuestions: z.array(z.string().min(1)).default([]),
}).superRefine((draft, context) => {
  const hasMaterial = [
    draft.goal,
    draft.settingScope,
    draft.timeScope,
    draft.mainConflict,
    draft.outline,
    ...draft.keyCharacters,
    ...draft.keyLocations,
    ...draft.openQuestions,
  ].some((value) => value.trim().length > 0);
  if (!hasMaterial) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "卷策划草案为空，至少应包含一个可讨论的结论或待确认问题。",
    });
  }
});

export type VolumePlanningDraft = z.infer<typeof VolumePlanningDraftSchema>;
