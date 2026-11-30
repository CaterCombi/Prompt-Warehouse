import type { Request, Response } from "express";
import * as webhooks from "gocardless-nodejs/webhooks";
import { db } from "@workspace/db";
import { gcSettings } from "@workspace/db/schema";
import { insertGoCardlessEvents, mapGoCardlessEvent } from "./gocardlessStore.js";
import { processPendingGoCardlessEvents, readEventEnvironment } from "./gocardlessEvents.js";
import { logger } from "./logger.js";

type IncomingEvent = {
  id?: string;
  resource_type?: string;
  action?: string;
  created_at?: string;
  links?: Record<string, string>;
  details?: Record<string, unknown>;
  source?: Record<string, unknown>;
};

export async function handleGoCardlessWebhook(req: Request, res: Response): Promise<void> {
  const secret = process.env.GOCARDLESS_WEBHOOK_SECRET?.trim();
  if (!secret) {
    res.status(503).json({ error: "GoCardless webhooks are not configured." });
    return;
  }
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: "Webhook request body must be raw JSON." });
    return;
  }
  const signature = req.get("Webhook-Signature");
  if (!signature) {
    res.status(498).end();
    return;
  }

  let events: IncomingEvent[];
  try {
    events = webhooks.parse(req.body, secret, signature) as IncomingEvent[];
  } catch (error) {
    const invalidSignature = error instanceof Error && error.name === "InvalidSignatureError";
    logger.warn({
      operation: "webhook_signature_check",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, invalidSignature ? "GoCardless webhook signature rejected" : "GoCardless webhook body rejected");
    res.status(invalidSignature ? 498 : 400).end();
    return;
  }

  if (!Array.isArray(events)) {
    res.status(400).json({ error: "Webhook event list is invalid." });
    return;
  }

  const sourceOrigin = req.get("Origin") ?? req.get("X-GoCardless-Origin") ?? null;
  let originMatchesEnvironment = true;
  try {
    originMatchesEnvironment = readEventEnvironment(sourceOrigin);
  } catch (error) {
    logger.error({
      operation: "webhook_environment_check",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless webhook environment could not be checked");
    res.status(503).end();
    return;
  }

  const mappedEvents = events
    .map(event => mapGoCardlessEvent(event, sourceOrigin, !originMatchesEnvironment))
    .filter((event): event is NonNullable<typeof event> => Boolean(event));
  if (mappedEvents.length !== events.length) {
    res.status(400).json({ error: "Webhook event identifiers are invalid." });
    return;
  }

  try {
    await insertGoCardlessEvents(mappedEvents);
    await db.insert(gcSettings).values({ id: "default", lastWebhookReceivedAt: new Date() })
      .onConflictDoUpdate({
        target: gcSettings.id,
        set: { lastWebhookReceivedAt: new Date(), updatedAt: new Date() },
      });
  } catch (error) {
    logger.error({
      operation: "webhook_persist",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless webhook could not be stored");
    res.status(500).end();
    return;
  }

  res.status(204).end();
  setImmediate(() => {
    void processPendingGoCardlessEvents();
  });
}
