import React from "react";
import PlanCardV2 from "./PlanCardV2";

const monthlyStarterPlanId: any = process.env.NEXT_PUBLIC_BUSINESS_PLAN_MONTHLY;
const yearlyStarterPlanId: any = process.env.NEXT_PUBLIC_BUSINESS_PLAN_YEARLY;

// Function to find the correct price based on the ID and interval
export function findBusinessPlanPrice(prices: any) {
  let monthlyPrice: number | null = null;
  let yearlyPrice: number | null = null;

  prices.forEach((price: any) => {
    if (price.priceId === monthlyStarterPlanId && price.interval === "month") {
      monthlyPrice = price.unit_amount / 100;
    }
    if (price.priceId === yearlyStarterPlanId && price.interval === "year") {
      yearlyPrice = price.unit_amount / 100;
    }
  });

  return { monthlyPrice, yearlyPrice };
}

function BusinessplanBox({
  handleClick,
  prices,
  isYearlyPlan,
  activePlan,
  isNextPlan,
}: any) {
  const { monthlyPrice, yearlyPrice } = findBusinessPlanPrice(prices);

  const isPlanActive = Boolean(
    (activePlan?.id === monthlyStarterPlanId ||
      activePlan?.id === yearlyStarterPlanId) &&
      activePlan?.active
  );

  return (
    <PlanCardV2
      name="Business"
      tagline="For small and medium businesses"
      icon="building"
      tone="orange"
      monthlyPrice={monthlyPrice}
      yearlyPrice={yearlyPrice}
      isYearlyPlan={isYearlyPlan}
      isActive={isPlanActive}
      isCancelled={isPlanActive && isNextPlan == false}
      onSelect={() =>
        handleClick(isYearlyPlan ? yearlyStarterPlanId : monthlyStarterPlanId)
      }
      features={[
        "5 Agent",
        isYearlyPlan ? "3,00,000 messages/month" : "25,000 messages/month",
        "Unlimited website links allowed for training",
        "Website/Whatsapp/Telegram integration",
        "5M characters",
        "Unlimited leads",
        "Included 1 year conversation history",
        "3.5 & 4 & 4o LLM Models",
      ]}
    />
  );
}

export default BusinessplanBox;
