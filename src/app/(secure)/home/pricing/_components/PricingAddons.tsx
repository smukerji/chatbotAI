import Image from "next/image";
import React, { useEffect, useState } from "react";
import zoho from "../../../../../../public/svgs/zohocrm.svg";
import whatsapp from "../../../../../../public/whatsapp.webp";
import telegram from "../../../../../../public/telegram.webp";
import hubspot from "../../../../../../public/hubspot.webp";
import slack from "../../../../../../public/slack.svg";
import messenger from "../../../../../../public/svgs/messenger.svg";
import sevenrooms from "../../../../../../public/svgs/sevenrooms.svg";
import mindbody from "../../../../../../public/svgs/mindbody.svg";
import instagram from "../../../../../../public/svgs/instagram.svg";
import axios from "axios";
import { useCookies } from "react-cookie";

const trainingData: any = process.env.NEXT_PUBLIC_TRAINING_DATA_MONTHLY;
const trainingDataYearly: any = process.env.NEXT_PUBLIC_TRAINING_DATA_YEARLY;
const conversationHistoryMonthly: any =
  process.env.NEXT_PUBLIC_CONVERSATION_HISTORY_MONTHLY;
const conversationHistoryYearly: any =
  process.env.NEXT_PUBLIC_CONVERSATION_HISTORY_YEARLY;
const leadsMonthly: any = process.env.NEXT_PUBLIC_LEADS_MONTHLY;
const leadsYearly: any = process.env.NEXT_PUBLIC_LEADS_YEARLY;
const onBoarding: any = process.env.NEXT_PUBLIC_ONBOARDING_FEES;
const whatsappIdMonthly: any = process.env.NEXT_PUBLIC_WHATSAPP_PLAN_ID_MONTHLY;
const whatsappIdYearly: any = process.env.NEXT_PUBLIC_WHATSAPP_PLAN_ID_YEARLY;
const slackIdMonthly: any = process.env.NEXT_PUBLIC_SLACK_PLAN_ID_MONTHLY;
const slackIdYearly: any = process.env.NEXT_PUBLIC_SLACK_PLAN_ID_YEARLY;
const telegramIdMonthly: any = process.env.NEXT_PUBLIC_TELEGRAM_PLAN_ID_MONTHLY;
const telegramIdYearly: any = process.env.NEXT_PUBLIC_TELEGRAM_PLAN_ID_YEARLY;
const msgSmall: any = process.env.NEXT_PUBLIC_MESSAGESMALL_PLAN_ID;
const msgLarge: any = process.env.NEXT_PUBLIC_MESSAGELARGE_PLAN_ID;

function findPrice(prices: any, envPriceId: string) {
  const priceObj = prices.find(
    (price: any) => price.priceId === envPriceId
    // && price.interval === interval
  );
  return priceObj ? priceObj.unit_amount / 100 : null;
}

const fmt = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : `$${n.toLocaleString()}`;

const Icon = ({ d }: { d: string }) => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="#fff"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={d} />
  </svg>
);

const D = {
  msg: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  book: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
  users:
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
  chart: "M3 3v18h18M7 15l4-4 3 3 5-6",
  star: "M12 2 15 8.5 22 9.3 17 14 18.2 21 12 17.8 5.8 21 7 14 2 9.3 9 8.5z",
};

type Item = {
  name: string;
  logo?: any;
  icon?: string;
  tone?: string;
  price?: number | null;
  period?: string;
  purchased?: boolean;
  soon?: boolean;
  onClick?: () => void;
};

function PricingAddons({
  pricing,
  handleAddonClick,
  isYearlyPlan,
  isNextPlan,
}: any) {
  const [isOpen, setIsOpen] = useState(true);
  const [cookies] = useCookies(["userId"]);
  const [addonData, setAddonData] = useState<any>();
  const [, setIsNextAddon] = useState<any>(null);

  const handleClick = () => {
    setIsOpen(!isOpen);
  };

  // Utility function to check if a plan is active
  const isPlanActive = (planId: any) => {
    return addonData?.some((item: any) => item.id === planId);
  };

  const msgSmallPrice = findPrice(pricing, msgSmall);
  const msgLargePrice = findPrice(pricing, msgLarge);
  const onBoardingPrice = findPrice(pricing, onBoarding);
  const trainingDataPrice = findPrice(pricing, trainingData);
  const conversationHistoryPrice = findPrice(
    pricing,
    isYearlyPlan ? conversationHistoryYearly : conversationHistoryMonthly
  );
  const leadsPrice = findPrice(
    pricing,
    isYearlyPlan ? leadsYearly : leadsMonthly
  );
  const whatsappPrice = findPrice(
    pricing,
    isYearlyPlan ? whatsappIdYearly : whatsappIdMonthly
  );
  const slackPrice = findPrice(
    pricing,
    isYearlyPlan ? slackIdYearly : slackIdMonthly
  );
  const telegramPrice = findPrice(
    pricing,
    isYearlyPlan ? telegramIdYearly : telegramIdMonthly
  );

  const fetchAddonDetail = async () => {
    try {
      const response = await axios.post(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/BillingAndUsage/api/cancel-plan/addon`,
        {
          u_id: cookies.userId,
        }
      );

      setAddonData(response.data.subscriptionData);
      setIsNextAddon(response.data.addonDetails);
    } catch (error) {
      console.log("error", error);
    }
  };

  useEffect(() => {
    fetchAddonDetail();
  }, []);

  const locked = isNextPlan == false;

  const integrations: Item[] = [
    {
      name: "WhatsApp",
      logo: whatsapp,
      price: whatsappPrice,
      period: "per month",
      purchased:
        isPlanActive(whatsappIdMonthly) || isPlanActive(whatsappIdYearly),
      onClick: () =>
        handleAddonClick(isYearlyPlan ? whatsappIdYearly : whatsappIdMonthly),
    },
    {
      name: "Telegram",
      logo: telegram,
      price: telegramPrice,
      period: "per month",
      purchased:
        isPlanActive(telegramIdMonthly) || isPlanActive(telegramIdYearly),
      onClick: () =>
        handleAddonClick(isYearlyPlan ? telegramIdYearly : telegramIdMonthly),
    },
    {
      name: "Slack",
      logo: slack,
      price: slackPrice,
      period: "per month",
      purchased: isPlanActive(slackIdMonthly) || isPlanActive(slackIdYearly),
      onClick: () =>
        handleAddonClick(isYearlyPlan ? slackIdYearly : slackIdMonthly),
    },
    { name: "Instagram", logo: instagram, soon: true },
    { name: "Messenger", logo: messenger, soon: true },
    { name: "Sevenrooms", logo: sevenrooms, soon: true },
    { name: "Mindbody", logo: mindbody, soon: true },
    { name: "Hubspot", logo: hubspot, soon: true },
    { name: "Zoho CRM", logo: zoho, soon: true },
  ];

  const boosts: Item[] = [
    {
      name: "5K Messages",
      icon: D.msg,
      tone: "blue",
      price: msgSmallPrice,
      period: "per month",
      onClick: () => handleAddonClick(msgSmall),
    },
    {
      name: "10K Messages",
      icon: D.msg,
      tone: "violet",
      price: msgLargePrice,
      period: "per month",
      onClick: () => handleAddonClick(msgLarge),
    },
    {
      name: "Training Data (1M)",
      icon: D.book,
      tone: "green",
      price: trainingDataPrice,
      period: "per month",
      onClick: () => handleAddonClick(trainingData),
    },
    {
      name: "Conversation History (3 Years)",
      icon: D.history,
      tone: "pink",
      price: conversationHistoryPrice,
      period: "per month",
      purchased:
        isPlanActive(conversationHistoryMonthly) ||
        isPlanActive(conversationHistoryYearly),
      onClick: () =>
        handleAddonClick(
          isYearlyPlan ? conversationHistoryYearly : conversationHistoryMonthly
        ),
    },
    {
      name: "Lead (Unlimited) Individual",
      icon: D.users,
      tone: "orange",
      price: leadsPrice,
      period: "per month",
      purchased: isPlanActive(leadsMonthly) || isPlanActive(leadsYearly),
      onClick: () =>
        handleAddonClick(isYearlyPlan ? leadsYearly : leadsMonthly),
    },
    { name: "Sentiment Dashboard", icon: D.chart, tone: "muted", soon: true },
  ];

  const onboardingItem: Item = {
    name: "Onboarding",
    icon: D.star,
    tone: "brand",
    price: onBoardingPrice,
    period: "one-off",
    purchased: isPlanActive(onBoarding),
    onClick: () => handleAddonClick(onBoarding),
  };

  const renderItem = (it: Item) => (
    <div key={it.name} className={`pv2-addon ${it.soon ? "is-soon" : ""}`}>
      {it.logo ? (
        <span className="pv2-addon-logo">
          <Image src={it.logo} alt="" width={26} height={26} />
        </span>
      ) : (
        <span className={`pv2-addon-icon pv2-g-${it.tone}`}>
          <Icon d={it.icon as string} />
        </span>
      )}
      <div className="pv2-addon-body">
        <div className="pv2-addon-name">{it.name}</div>
        <div className="pv2-addon-price">
          {it.soon ? (
            "Coming soon"
          ) : (
            <>
              <strong>{fmt(it.price)}</strong> {it.period}
            </>
          )}
        </div>
      </div>
      {!it.soon &&
        (it.purchased ? (
          <button
            type="button"
            className="pv2-addon-btn is-owned"
            disabled
            title="Already Purchased"
          >
            Purchased
          </button>
        ) : (
          <button
            type="button"
            className="pv2-addon-btn"
            onClick={it.onClick}
            disabled={locked}
          >
            Get Add-on
          </button>
        ))}
    </div>
  );

  return (
    <section className="pv2-addons" aria-label="Add-ons">
      <button
        type="button"
        className="pv2-section-toggle"
        onClick={handleClick}
        aria-expanded={isOpen}
      >
        <span>
          <span className="pv2-section-title">Add-ons</span>
          <span className="pv2-section-sub">
            Boost any plan with extra channels, messages and memory
          </span>
        </span>
        <svg
          className={`pv2-chev ${isOpen ? "is-open" : ""}`}
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {isOpen && (
        <div className="pv2-addons-body">
          <h4 className="pv2-group-title">Integration options</h4>
          <div className="pv2-addon-grid">{integrations.map(renderItem)}</div>

          <h4 className="pv2-group-title">Boosts</h4>
          <div className="pv2-addon-grid">{boosts.map(renderItem)}</div>

          <h4 className="pv2-group-title">Onboarding</h4>
          <div className="pv2-addon-grid">{renderItem(onboardingItem)}</div>
        </div>
      )}
    </section>
  );
}

export default PricingAddons;
