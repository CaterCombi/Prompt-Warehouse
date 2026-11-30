import { createHash } from "node:crypto";

export type ScheduleVisit = {
  externalId: string;
  jobRef: string | null;
  jobType: string | null;
  assetRef: string | null;
  site: string | null;
  engineer: string | null;
  status: string | null;
  scheduledAt: Date;
};

export type ScheduleVisitChange = {
  before: ScheduleVisit;
  after: ScheduleVisit;
};

const visitValues = (visit: ScheduleVisit) => ({
  externalId: visit.externalId,
  jobRef: visit.jobRef,
  jobType: visit.jobType,
  assetRef: visit.assetRef,
  site: visit.site,
  engineer: visit.engineer,
  status: visit.status,
  scheduledAt: visit.scheduledAt.toISOString(),
});

export function scheduleFingerprint(visits: ScheduleVisit[]): string {
  const serialized = visits
    .map(visitValues)
    .sort((a, b) => a.externalId.localeCompare(b.externalId));
  return createHash("sha256").update(JSON.stringify(serialized)).digest("hex");
}

const jobRefKey = (jobRef: string | null) => jobRef?.trim().toLowerCase().replace(/\s+/g, " ") ?? "";

export function previewScheduleChanges(incoming: ScheduleVisit[], current: ScheduleVisit[]) {
  const additions: ScheduleVisit[] = [];
  const updates: ScheduleVisitChange[] = [];
  const removals: ScheduleVisit[] = [];
  let unchangedCount = 0;
  const newById = new Map(incoming.map(visit => [visit.externalId, visit]));
  const oldById = new Map(current.map(visit => [visit.externalId, visit]));

  for (const [externalId, oldVisit] of oldById) {
    const newVisit = newById.get(externalId);
    if (!newVisit) continue;
    if (JSON.stringify(visitValues(oldVisit)) === JSON.stringify(visitValues(newVisit))) {
      unchangedCount++;
    } else {
      updates.push({ before: oldVisit, after: newVisit });
    }
    oldById.delete(externalId);
    newById.delete(externalId);
  }

  const oldByJobRef = new Map<string, ScheduleVisit[]>();
  const newByJobRef = new Map<string, ScheduleVisit[]>();
  for (const visit of oldById.values()) {
    const key = jobRefKey(visit.jobRef);
    if (key) oldByJobRef.set(key, [...(oldByJobRef.get(key) ?? []), visit]);
  }
  for (const visit of newById.values()) {
    const key = jobRefKey(visit.jobRef);
    if (key) newByJobRef.set(key, [...(newByJobRef.get(key) ?? []), visit]);
  }
  for (const [key, oldVisits] of oldByJobRef) {
    const newVisits = newByJobRef.get(key);
    if (oldVisits.length !== 1 || newVisits?.length !== 1) continue;
    updates.push({ before: oldVisits[0]!, after: newVisits[0]! });
    oldById.delete(oldVisits[0]!.externalId);
    newById.delete(newVisits[0]!.externalId);
  }

  additions.push(...newById.values());
  removals.push(...oldById.values());
  const byDate = (a: ScheduleVisit, b: ScheduleVisit) =>
    a.scheduledAt.getTime() - b.scheduledAt.getTime() || a.externalId.localeCompare(b.externalId);
  additions.sort(byDate);
  removals.sort(byDate);
  updates.sort((a, b) => byDate(a.after, b.after));
  return { additions, updates, removals, unchangedCount };
}