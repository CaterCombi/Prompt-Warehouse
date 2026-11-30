import app from "./app";
import { logger } from "./lib/logger";
import { scheduleMonthlyMarketingReportSharePointUpload } from "./lib/marketingMonthlyReportScheduler.js";
import { scheduleMonthlyServiceDeskReportSharePointUpload } from "./lib/serviceDeskMonthlyReportScheduler.js";
import { scheduleServiceDeskSync } from "./lib/serviceDeskScheduler.js";
import { scheduleGoCardlessCatchup } from "./lib/gocardlessSync.js";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  scheduleServiceDeskSync();
  scheduleMonthlyMarketingReportSharePointUpload();
  scheduleMonthlyServiceDeskReportSharePointUpload();
  scheduleGoCardlessCatchup();
});
