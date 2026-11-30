import { ReplitConnectors } from "@replit/connectors-sdk";
import { and, eq } from "drizzle-orm";
import { db, marketingMonthlyReportEmails } from "@workspace/db";
import { logger } from "./logger.js";
import {
  dueMarketingReportMonth,
  monthlyMarketingReportFilename,
} from "./marketingMonthlyReportCore.js";
import { loadMonthlyMarketingReport } from "./marketingMonthlyReportData.js";
import { generateMonthlyMarketingReportPdf } from "./marketingMonthlyReportPdf.js";

const RECIPIENTS = ["nova@catercombi.com", "james@catercombi.com"];
const OUTLOOK_SEND_MAIL_PATH = "/v1.0/me/sendMail";

type ReservationStatus = "sent" | "failed" | "unknown";

async function updateReservation(
  reportMonth: string,
  status: ReservationStatus,
  errorMessage: string | null,
  sentAt: Date | null = null,
) {
  await db.update(marketingMonthlyReportEmails)
    .set({ status, errorMessage, sentAt })
    .where(and(
      eq(marketingMonthlyReportEmails.reportMonth, reportMonth),
      eq(marketingMonthlyReportEmails.status, "sending"),
    ));
}

function formatMonthLabel(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, monthNumber - 1, 1)));
}

export async function runMonthlyMarketingReportEmailIfDue(now = new Date()) {
  if (process.env.NODE_ENV !== "production") {
    return { status: "disabled" as const };
  }

  const reportMonth = dueMarketingReportMonth(now);
  if (!reportMonth) return { status: "not_due" as const };

  const reservation = await db.insert(marketingMonthlyReportEmails)
    .values({ reportMonth, status: "sending" })
    .onConflictDoNothing()
    .returning({ reportMonth: marketingMonthlyReportEmails.reportMonth });

  if (!reservation.length) {
    return { status: "already_reserved" as const, reportMonth };
  }

  let report;
  let pdf: Uint8Array;
  try {
    report = await loadMonthlyMarketingReport(reportMonth, now);
    pdf = await generateMonthlyMarketingReportPdf(report);
  } catch (error) {
    try {
      await updateReservation(reportMonth, "failed", "Monthly report preparation failed");
    } catch {
      logger.error({ reportMonth }, "Could not record a failed monthly marketing report preparation");
    }
    throw error;
  }

  const label = formatMonthLabel(reportMonth);
  let response: Response;
  try {
    const connectors = new ReplitConnectors();
    response = await connectors.proxy("outlook", OUTLOOK_SEND_MAIL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: {
        message: {
          subject: `CaterCombi Marketing Report — ${label}`,
          body: {
            contentType: "Text",
            content: `Please find attached the monthly Marketing report for ${label} (${report.startDate} to ${report.endDate}). Unavailable sources are identified in the PDF; sample and reference metrics are not presented as live.`,
          },
          toRecipients: RECIPIENTS.map((address) => ({ emailAddress: { address } })),
          attachments: [{
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: monthlyMarketingReportFilename(reportMonth),
            contentType: "application/pdf",
            contentBytes: Buffer.from(pdf).toString("base64"),
          }],
        },
        saveToSentItems: true,
      },
    });
  } catch {
    try {
      await updateReservation(reportMonth, "unknown", "Outlook request outcome could not be confirmed");
    } catch {
      logger.error({ reportMonth }, "Could not record an uncertain monthly marketing email outcome");
    }
    logger.error({ reportMonth }, "Monthly marketing email outcome is uncertain; it will not be retried automatically");
    return { status: "unknown" as const, reportMonth };
  }

  if (!response.ok) {
    try {
      await updateReservation(reportMonth, "failed", `Outlook sendMail returned HTTP ${response.status}`);
    } catch {
      logger.error({ reportMonth }, "Could not record a rejected monthly marketing email");
    }
    logger.error({ reportMonth, status: response.status }, "Outlook rejected the monthly marketing report");
    return { status: "failed" as const, reportMonth };
  }

  try {
    await updateReservation(reportMonth, "sent", null, new Date());
  } catch {
    logger.error({ reportMonth }, "Outlook accepted the monthly marketing report but its sent status could not be recorded");
  }
  logger.info({ reportMonth }, "Monthly marketing report email sent");
  return { status: "sent" as const, reportMonth };
}
