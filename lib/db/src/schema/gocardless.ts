import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const gcCustomers = pgTable("gc_customers", {
  id: text("id").primaryKey(),
  companyName: text("company_name"),
  givenName: text("given_name"),
  familyName: text("family_name"),
  email: text("email"),
  createdAt: timestamp("created_at", { withTimezone: true }),
  hubspotCompanyId: text("hubspot_company_id"),
  hubspotCompanyName: text("hubspot_company_name"),
  matchMethod: text("match_method").notNull().default("none"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const gcMandates = pgTable("gc_mandates", {
  id: text("id").primaryKey(),
  customerId: text("customer_id"),
  status: text("status"),
  scheme: text("scheme"),
  reference: text("reference"),
  nextPossibleChargeDate: date("next_possible_charge_date", { mode: "string" }),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index("gc_mandates_customer_idx").on(table.customerId),
  index("gc_mandates_status_idx").on(table.status),
]);

export const gcSubscriptions = pgTable("gc_subscriptions", {
  id: text("id").primaryKey(),
  mandateId: text("mandate_id"),
  name: text("name"),
  amountPence: integer("amount_pence"),
  currency: text("currency"),
  intervalUnit: text("interval_unit"),
  status: text("status"),
  upcomingPaymentDate: date("upcoming_payment_date", { mode: "string" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index("gc_subscriptions_mandate_idx").on(table.mandateId),
  index("gc_subscriptions_status_idx").on(table.status),
]);

export const gcPayments = pgTable("gc_payments", {
  id: text("id").primaryKey(),
  mandateId: text("mandate_id"),
  subscriptionId: text("subscription_id"),
  amountPence: integer("amount_pence").notNull(),
  currency: text("currency").notNull(),
  chargeDate: date("charge_date", { mode: "string" }),
  status: text("status").notNull(),
  description: text("description"),
  failureCause: text("failure_cause"),
  failureDescription: text("failure_description"),
  willAttemptRetry: boolean("will_attempt_retry"),
  retryCount: integer("retry_count").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index("gc_payments_mandate_idx").on(table.mandateId),
  index("gc_payments_status_idx").on(table.status),
  index("gc_payments_charge_date_idx").on(table.chargeDate),
]);

export const gcEvents = pgTable("gc_events", {
  id: text("id").primaryKey(),
  resourceType: text("resource_type"),
  action: text("action"),
  resourceId: text("resource_id"),
  customerId: text("customer_id"),
  detailsOrigin: text("details_origin"),
  detailsCause: text("details_cause"),
  detailsDescription: text("details_description"),
  sourceOrigin: text("source_origin"),
  originMismatch: boolean("origin_mismatch").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  rawEvent: jsonb("raw_event").$type<Record<string, unknown>>().notNull(),
}, table => [
  index("gc_events_processed_idx").on(table.processedAt),
  index("gc_events_created_idx").on(table.createdAt),
  index("gc_events_customer_idx").on(table.customerId),
]);

export const gcAlerts = pgTable("gc_alerts", {
  id: serial("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => gcEvents.id, { onDelete: "cascade" }),
  severity: text("severity").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  customerId: text("customer_id").references(() => gcCustomers.id, { onDelete: "set null" }),
  hubspotCompanyId: text("hubspot_company_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  acknowledgedBy: text("acknowledged_by"),
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
  acknowledgementNote: text("acknowledgement_note"),
  teamsDeliveryStatus: text("teams_delivery_status").notNull().default("not_configured"),
  hubspotTaskStatus: text("hubspot_task_status").notNull().default("disabled"),
  hubspotTaskId: text("hubspot_task_id"),
}, table => [
  uniqueIndex("gc_alerts_event_unique").on(table.eventId),
  index("gc_alerts_severity_ack_idx").on(table.severity, table.acknowledgedAt),
]);

export const gcSettings = pgTable("gc_settings", {
  id: text("id").primaryKey().default("default"),
  createHubspotTasks: boolean("create_hubspot_tasks").notNull().default(false),
  alertOwnerId: text("alert_owner_id"),
  lastImportStartedAt: timestamp("last_import_started_at", { withTimezone: true }),
  lastImportFinishedAt: timestamp("last_import_finished_at", { withTimezone: true }),
  lastImportStatus: text("last_import_status").notNull().default("not_started"),
  lastImportError: text("last_import_error"),
  lastCatchupStartedAt: timestamp("last_catchup_started_at", { withTimezone: true }),
  lastCatchupFinishedAt: timestamp("last_catchup_finished_at", { withTimezone: true }),
  lastCatchupStatus: text("last_catchup_status").notNull().default("not_started"),
  lastCatchupError: text("last_catchup_error"),
  lastWebhookReceivedAt: timestamp("last_webhook_received_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});
