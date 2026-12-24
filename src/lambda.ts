import serverless from "serverless-http";
import { createApp } from "./app";
import { paymentService } from "./services/paymentService";

const app = createApp();

const httpHandler = serverless(app);

export const handler: typeof httpHandler = async (event, context) => {
  if ((event as { job?: string } | undefined)?.job !== "close-subscription-bills") return httpHandler(event, context);

  const now = new Date();
  let closed = 0;
  do {
    const batch = await paymentService.finalizeMonthlySubscriptions(20, now);
    closed += batch.closed;
    if (batch.failed) throw new Error("Some subscription bills could not be closed.");
    if (!batch.hasMore || !batch.closed) break;
  } while ((context as { getRemainingTimeInMillis(): number }).getRemainingTimeInMillis() > 10_000);
  return { closed };
};
