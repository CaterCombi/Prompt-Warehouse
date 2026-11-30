import { logger } from "../lib/logger.js";

export async function sendGoCardlessTeamsAlert(input: {
  title: string;
  message: string;
  severity: "red" | "amber" | "green";
  alertId: number;
}): Promise<"sent" | "failed" | "not_configured"> {
  const webhookUrl = process.env.ALERT_TEAMS_WEBHOOK_URL?.trim();
  if (!webhookUrl) return "not_configured";

  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        "@type": "MessageCard",
        "@context": "http://schema.org/extensions",
        summary: input.title,
        themeColor: input.severity === "red" ? "C62828" : input.severity === "amber" ? "EF6C00" : "2E7D32",
        title: input.title,
        text: input.message,
        potentialAction: [{
          "@type": "OpenUri",
          name: "Open this alert in Control Room",
          targets: [{
            os: "default",
            uri: `https://intranet.catercombi.com/accounts/direct-debits?alertId=${encodeURIComponent(String(input.alertId))}`,
          }],
        }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    logger.warn({
      upstream: "teams",
      endpoint: "incoming_webhook",
      durationMs: Date.now() - startedAt,
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless alert delivery failed");
    return "failed";
  }

  logger.info({
    upstream: "teams",
    endpoint: "incoming_webhook",
    statusCode: response.status,
    durationMs: Date.now() - startedAt,
  }, "GoCardless alert delivery completed");
  return response.ok ? "sent" : "failed";
}
