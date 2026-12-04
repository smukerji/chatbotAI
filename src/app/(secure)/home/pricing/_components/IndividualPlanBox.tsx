import React from "react";
import PlanCardV2 from "./PlanCardV2";

const monthlyStarterPlanId: any =
  process.env.NEXT_PUBLIC_INDIVIDUAL_PLAN_MONTHLY;
const yearlyStarterPlanId: any = process.env.NEXT_PUBLIC_INDIVIDUAL_PLAN_YEARLY;

// Function to find the correct price based on the ID and interval
export function findIndividualPlanPrice(prices: any) {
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

function IndividualPlanBox({
  handleClick,
  prices,
  isYearlyPlan,
  activePlan,
  isNextPlan,
  popular,
}: any) {
  const { monthlyPrice, yearlyPrice } = findIndividualPlanPrice(prices);

  const isPlanActive = Boolean(
    (activePlan?.id === monthlyStarterPlanId ||
      activePlan?.id === yearlyStarterPlanId) &&
      activePlan?.active
  );

  return (
    <PlanCardV2
      name="Individual"
      tagline="For small and medium businesses"
      icon="bolt"
      tone="blue"
      popular={popular}
      monthlyPrice={monthlyPrice}
      yearlyPrice={yearlyPrice}
      isYearlyPlan={isYearlyPlan}
      isActive={isPlanActive}
      isCancelled={isPlanActive && isNextPlan == false}
      onSelect={() =>
        handleClick(isYearlyPlan ? yearlyStarterPlanId : monthlyStarterPlanId)
      }
      features={[
        "1 Agent",
        isYearlyPlan ? "24,000 messages/month" : "2000 messages/month",
        "10 website links allowed for training",
        "Website integration",
        "1M characters",
        isYearlyPlan ? "Most recent 500 leads" : "Most recent 100 leads",
        isYearlyPlan
          ? "Included 1 year conversation history"
          : "30 days conversation history",
        "3.5 & 4 & 4o LLM Models",
      ]}
    />
  );
}

export default IndividualPlanBox;
