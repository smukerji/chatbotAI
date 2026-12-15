import { apiHandler } from "@/app/_helpers/server/api/api-handler";

/// Not used by the app, and unsafe as written: it cancelled any Stripe
/// subscription id sent by the browser. Plans are cancelled from
/// Billing & usage (home/BillingAndUsage/api/cancel-plan), which only acts on
/// the logged-in user's own plan.
async function gone() {
  return { status: 410, message: "This endpoint is no longer available." };
}

module.exports = apiHandler({
  DELETE: gone,
});
