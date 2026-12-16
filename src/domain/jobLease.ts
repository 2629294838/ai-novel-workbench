type Job = {
  running: boolean, attempt: string, until: number, currentSource: boolean,
  dispatch: "local" | "not_sent" | "sent" | "unknown"
}
export function recovery(job: Job, now: number) {
  if (!job.running) return "ignore"
  if (!job.currentSource) return "stale"
  if (job.until > now) return "wait"
  return job.dispatch === "local" || job.dispatch === "not_sent" ? "queue" : "verify"
}
export function mayCommit(job: Job, attempt: string, now: number) {
  return job.running && job.currentSource && job.attempt === attempt && now < job.until
}
