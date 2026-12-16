import { getDelivery, restoreDeleted, purgeDeleted, copyVersion } from "./delivery.ts";
import { getImports, getImport, removeImport, saveImport, publishImport } from "./imports.ts";
import { getSources, getInferences, applyInferences } from "./reverse.ts";
import { getRules, changeRule, saveStyle } from "./rules.ts";
import { getJobPreview, startJob, getJob } from "./jobs.ts";
import { getPlanning, changePlanning, getScenes, saveScenes } from "./planning.ts";
import { changeSchedule } from "./schedule.ts";
import { getContinuity, getImpact, changeException } from "./continuity.ts";
export const studioOps = {
  getDelivery,
  restoreDeleted,
  purgeDeleted,
  copyVersion,
  getImports,
  getImport,
  removeImport,
  saveImport,
  publishImport,
  getSources,
  getInferences,
  applyInferences,
  getRules,
  changeRule,
  saveStyle,
  getContinuity,
  getImpact,
  changeException,
  getJobPreview,
  startJob,
  getJob,
  getPlanning,
  changePlanning,
  getScenes,
  saveScenes,
  changeSchedule,
};
