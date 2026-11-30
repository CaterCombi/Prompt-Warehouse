import { createHash } from "node:crypto";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  serviceDeskAssets,
  serviceDeskIngestionLog,
  serviceDeskJobs,
  serviceDeskReminderEmails,
} from "@workspace/db/schema";
import { logger } from "./logger.js";
import {
  buildAllJobsReportEarlyWarningEmail,
  type JoblogicAllJobsReportEarlyWarning,
} from "./joblogicAllJobsReportCore.js";
import { canonicalServiceDeskJobType } from "./serviceDeskJobTypes.js";
import {
  buildRentalReminderEmail,
  getUpcomingServiceAnniversary,
  normaliseReminderAssetRef,
  parseReminderAssetRefs,
} from "./serviceDeskReminderCore.js";

const INSTALLATION_JOB_TYPES = new Set(["Rental installation", "Sale installation"]);
const OUTLOOK_SEND_MAIL_PATH = "/v1.0/me/sendMail";

type ReminderStatus = "sent" | "failed" | "unknown";

export async function sendJoblogicAllJobsReportEarlyWarning(
  warning: JoblogicAllJobsReportEarlyWarning,
): Promise<boolean> {
  const recipient = process.env.SERVICE_DESK_REMINDER_RECIPIENT_EMAIL?.trim();
  if (!recipient) {
    throw new Error("SERVICE_DESK_REMINDER_RECIPIENT_EMAIL must be configured");
  }

  const externalId = `joblogic_all_jobs_early_warning:${createHash("sha256")
    .update(`${warning.filename}\0${warning.sourceModifiedAt}`)
    .digest("hex")}`;
  const reservation = await db.insert(serviceDeskIngestionLog)
    .values({
      externalId,
      source: "joblogic_all_jobs",
      status: "pending",
      metadata: {
        kind: "monthly_all_jobs_early_warning",
        filename: warning.filename,
        sourceModifiedAt: warning.sourceModifiedAt,
        ageDays: warning.ageDays,
        maxAgeDays: warning.maxAgeDays,
        remainingDays: warning.remainingDays,
        delivery: "pending",
      },
    })
    .onConflictDoNothing()
    .returning({ id: serviceDeskIngestionLog.id });

  if (!reservation.length) return false;

  const email = buildAllJobsReportEarlyWarningEmail(warning);
  const connectors = new ReplitConnectors();
  let response: Response;
  try {
    response = await connectors.proxy("outlook", OUTLOOK_SEND_MAIL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        message: {
          subject: email.subject,
          body: { contentType: "Text", content: email.content },
          toRecipients: [{ emailAddress: { address: recipient } }],
        },
        saveToSentItems: true,
      },
    });
  } catch {
    await updateJoblogicWarningReservation(reservation[0].id, "unknown");
    logger.error(
      { filename: warning.filename },
      "Joblogic All Jobs early-warning email outcome is uncertain; it will not be retried automatically",
    );
    return true;
  }

  if (response.ok) {
    await updateJoblogicWarningReservation(reservation[0].id, "sent");
    logger.info(
      { filename: warning.filename },
      "Joblogic All Jobs early-warning email sent",
    );
    return true;
  }

  await updateJoblogicWarningReservation(reservation[0].id, "failed");
  logger.error(
    { filename: warning.filename, status: response.status },
    "Joblogic All Jobs early-warning email was rejected",
  );
  return true;
}

async function updateJoblogicWarningReservation(
  id: number,
  delivery: "sent" | "failed" | "unknown",
): Promise<void> {
  try {
    const [record] = await db.select({
      metadata: serviceDeskIngestionLog.metadata,
    }).from(serviceDeskIngestionLog)
      .where(eq(serviceDeskIngestionLog.id, id))
      .limit(1);
    const metadata = record?.metadata && typeof record.metadata === "object"
      ? record.metadata as Record<string, unknown>
      : {};
    await db.update(serviceDeskIngestionLog)
      .set({
        status: delivery === "sent" ? "success" : "error",
        metadata: { ...metadata, delivery },
      })
      .where(eq(serviceDeskIngestionLog.id, id));
  } catch {
    logger.error(
      { delivery },
      "Joblogic All Jobs early-warning delivery status could not be saved",
    );
  }
}

async function updateReservation(
  assetRef: string,
  serviceDueDate: string,
  status: ReminderStatus,
  errorMessage: string | null,
  sentAt: Date | null = null,
): Promise<void> {
  await db.update(serviceDeskReminderEmails)
    .set({ status, errorMessage, sentAt })
    .where(and(
      eq(serviceDeskReminderEmails.assetRef, assetRef),
      eq(serviceDeskReminderEmails.serviceDueDate, serviceDueDate),
      eq(serviceDeskReminderEmails.status, "sending"),
    ));
}

export async function runServiceDeskRentalReminderEmails(
  now: Date = new Date(),
): Promise<{
  assetsChecked: number;
  assetsWithoutInstallationDate: number;
  dueCandidates: number;
  alreadyReserved: number;
  sent: number;
  failed: number;
  unknown: number;
}> {
  if (process.env.NODE_ENV !== "production") {
    throw new Error("Rental service reminder emails are only enabled in production");
  }

  const recipient = process.env.SERVICE_DESK_REMINDER_RECIPIENT_EMAIL?.trim();
  if (!recipient) {
    throw new Error("SERVICE_DESK_REMINDER_RECIPIENT_EMAIL must be configured");
  }

  const [assets, completedJobs] = await Promise.all([
    db.select({
      assetRef: serviceDeskAssets.assetRef,
      description: serviceDeskAssets.description,
      customer: serviceDeskAssets.customer,
    })
      .from(serviceDeskAssets)
      .where(sql`lower(trim(coalesce(${serviceDeskAssets.serviceType}, ''))) = 'rental' or (trim(coalesce(${serviceDeskAssets.serviceType}, '')) = '' and lower(trim(coalesce(${serviceDeskAssets.customer}, ''))) in (select lower(trim(customer)) from service_desk_assets where lower(trim(coalesce(service_type, ''))) = 'rental'))`),
    db.select({
      assetRef: serviceDeskJobs.assetRef,
      jobType: serviceDeskJobs.jobType,
      completedAt: serviceDeskJobs.completedAt,
    })
      .from(serviceDeskJobs)
      .where(isNotNull(serviceDeskJobs.completedAt)),
  ]);

  const installationDates = new Map<string, Date>();
  for (const job of completedJobs) {
    if (!job.completedAt || !INSTALLATION_JOB_TYPES.has(canonicalServiceDeskJobType(job.jobType))) continue;
    for (const assetRef of parseReminderAssetRefs(job.assetRef)) {
      const existingDate = installationDates.get(assetRef);
      if (!existingDate || job.completedAt < existingDate) {
        installationDates.set(assetRef, job.completedAt);
      }
    }
  }

  const summary = {
    assetsChecked: assets.length,
    assetsWithoutInstallationDate: 0,
    dueCandidates: 0,
    alreadyReserved: 0,
    sent: 0,
    failed: 0,
    unknown: 0,
  };
  const connectors = new ReplitConnectors();
  const seenAssets = new Set<string>();

  for (const asset of assets) {
    const normalizedAssetRef = normaliseReminderAssetRef(asset.assetRef);
    if (!normalizedAssetRef || seenAssets.has(normalizedAssetRef)) continue;
    seenAssets.add(normalizedAssetRef);

    const installationDate = installationDates.get(normalizedAssetRef);
    if (!installationDate) {
      summary.assetsWithoutInstallationDate++;
      continue;
    }

    const anniversary = getUpcomingServiceAnniversary(installationDate, now);
    if (!anniversary || anniversary.daysUntilDue !== 30) continue;
    summary.dueCandidates++;

    const reservation = await db.insert(serviceDeskReminderEmails)
      .values({
        assetRef: normalizedAssetRef,
        serviceDueDate: anniversary.dueDate,
        status: "sending",
      })
      .onConflictDoNothing()
      .returning({ id: serviceDeskReminderEmails.id });

    if (!reservation.length) {
      summary.alreadyReserved++;
      continue;
    }

    const email = buildRentalReminderEmail(
      asset,
      installationDate,
      anniversary.dueDate,
      anniversary.daysUntilDue,
    );
    let response: Response;
    try {
      response = await connectors.proxy("outlook", OUTLOOK_SEND_MAIL_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: {
          message: {
            subject: email.subject,
            body: { contentType: "Text", content: email.content },
            toRecipients: [{ emailAddress: { address: recipient } }],
          },
          saveToSentItems: true,
        },
      });
    } catch {
      summary.unknown++;
      try {
        await updateReservation(
          normalizedAssetRef,
          anniversary.dueDate,
          "unknown",
          "Outlook request outcome could not be confirmed",
        );
      } catch {
        logger.error({ serviceDueDate: anniversary.dueDate }, "Could not record an uncertain rental reminder email outcome");
      }
      logger.error({ serviceDueDate: anniversary.dueDate }, "Rental reminder email outcome is uncertain; it will not be retried automatically");
      continue;
    }

    if (response.ok) {
      summary.sent++;
      try {
        await updateReservation(normalizedAssetRef, anniversary.dueDate, "sent", null, new Date());
      } catch {
        logger.error({ serviceDueDate: anniversary.dueDate }, "Outlook accepted a rental reminder email but its sent status could not be recorded");
      }
      continue;
    }

    summary.failed++;
    try {
      await updateReservation(
        normalizedAssetRef,
        anniversary.dueDate,
        "failed",
        `Outlook sendMail returned HTTP ${response.status}`,
      );
    } catch {
      logger.error({ serviceDueDate: anniversary.dueDate }, "Could not record a rejected rental reminder email");
    }
    logger.error({ status: response.status, serviceDueDate: anniversary.dueDate }, "Outlook rejected a rental reminder email");
  }

  logger.info(summary, "Rental service reminder email check completed");
  return summary;
}