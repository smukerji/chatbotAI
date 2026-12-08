import React from "react";
import PlanCardV2 from "./PlanCardV2";

const monthlyStarterPlanId: any = process.env.NEXT_PUBLIC_STARTER_PLAN_MONTHLY;
const yearlyStarterPlanId: any = process.env.NEXT_PUBLIC_STARTER_PLAN_YEARLY;

// Function to find the correct price based on the ID and interval
export function findStarterPlanPrice(prices: any) {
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

function StarterPlanBox({
  handleClick,
  prices,
  isYearlyPlan,
  activePlan,
  isNextPlan,
}: any) {
  const { monthlyPrice, yearlyPrice } = findStarterPlanPrice(prices);

  const isPlanActive = Boolean(
    (activePlan?.id === monthlyStarterPlanId ||
      activePlan?.id === yearlyStarterPlanId) &&
      activePlan?.active
  );

  return (
    <PlanCardV2
      name="Starter"
      tagline="For startups or personal use"
      icon="seed"
      tone="green"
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
        isYearlyPlan ? "6000 messages/month" : "500 messages/month",
        "5 website links allowed for training",
        "Website integration",
        "30,000 characters allowed for training",
        isYearlyPlan ? "Most recent 50 leads" : "Most recent 10 leads",
        isYearlyPlan
          ? "3 months conversation history"
          : "2 days conversation history",
        "3.5 & 4o LLM Models",
      ]}
    />
  );
}

export default StarterPlanBox;
