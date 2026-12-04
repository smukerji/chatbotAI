"use client";
import React, { useEffect, useState } from "react";
import TrLoader from "@/app/_components/TrLoader";
import "../stripe.scss";
import "./pricing-v2.scss";
import { useSession } from "next-auth/react";
import { useCookies } from "react-cookie";
import StarterPlanBox, { findStarterPlanPrice } from "./StarterPlanBox";
import IndividualPlanBox, { findIndividualPlanPrice } from "./IndividualPlanBox";
import BusinessplanBox, { findBusinessPlanPrice } from "./BusinessplanBox";
import { useRouter } from "next/navigation";
import CryptoJS from "crypto-js";
import axios from "axios";
import PricingAddons from "./PricingAddons";
import SecondaryHeader from "@/app/_components/Secondary-Header/SecondaryHeader";

const msgSmall: any = process.env.NEXT_PUBLIC_MESSAGESMALL_PLAN_ID;
const msgLarge: any = process.env.NEXT_PUBLIC_MESSAGELARGE_PLAN_ID;
const onBoarding: any = process.env.NEXT_PUBLIC_ONBOARDING_FEES;
const trainingData: any = process.env.NEXT_PUBLIC_TRAINING_DATA_MONTHLY;

function PricingWrapperNew({ firstPurchase = false }) {
  const [planLoading, setPlanLoading] = useState(true);
  const [pricesLoading, setPricesLoading] = useState(true);
  const loading = planLoading || pricesLoading;
  const [cookies, setCookie] = useCookies(["userId"]);
  const [isYearlyPlan, setIsYearlyPlan] = useState(false);
  const [prices, setPrices] = useState([]);
  const router = useRouter();
  const [activePlan, setActivePlan] = useState<any>();
  const cryptoSecret = process.env.NEXT_PUBLIC_CRYPTO_SECRET;
  const [isNextPlan, setIsNextPlan] = useState();

  const { status } = useSession();

  const u_id: any = cookies.userId;

  function encryptPriceId(priceId: string) {
    if (!cryptoSecret) {
      throw new Error("Crypto secret is not defined");
    }
    return CryptoJS.AES.encrypt(priceId, cryptoSecret).toString();
  }

  async function handleClick(priceId: string) {
    if (cookies?.userId) {
      const a = encryptPriceId(priceId);
      const encryptedPriceId = encodeURIComponent(a);
      const isActive = activePlan?.active;
      let urlParams = `priceId=${encryptedPriceId}&type=recurring`;
      if (isActive) {
        urlParams += `&isActive=${isActive}`;
      }
      router.push(
        `/home/pricing/plan-checkout?${urlParams}&firstPurchase=${firstPurchase}`
      );
    } else {
      router.push("/account/login");
    }
  }

  async function handleAddonClick(priceId: string) {
    if (cookies?.userId) {
      const a = encryptPriceId(priceId);
      const encryptedPriceId = encodeURIComponent(a);

      let type;

      if (
        priceId === msgSmall ||
        priceId === msgLarge ||
        priceId === onBoarding ||
        priceId === trainingData
      ) {
        type = "oneoff";
      } else {
        type = "recurring";
      }

      router.push(
        `/home/pricing/plan-checkout?priceId=${encryptedPriceId}&source=addon&type=${type}&firstPurchase=${firstPurchase}`
      );
    } else {
      router.push("/account/login");
    }
  }

  // FIXME - Check status of plan before setting any active plan
  const checkPlan = async () => {
    try {
      setPlanLoading(true);
      //ANCHOR - Checking existing plan details
      const checkPlan = await axios.put(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing/stripe-payment-gateway/check-plan`,
        {
          u_id: u_id,
        }
      );

      setActivePlan(checkPlan?.data?.price);

      setIsNextPlan(checkPlan?.data?.isNextPlan);

      // for setting tab monthly/yearly according to active plan
      const duration = checkPlan?.data?.duration;
      setIsYearlyPlan(duration === "year" ? true : false);
    } catch (error) {
      console.log("error", error);
    } finally {
      setPlanLoading(false);
    }
  };

  const fetchPrices = async () => {
    try {
      setPricesLoading(true);
      const response = await axios.post(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing/stripe-payment-gateway/get-plan-prices`,
        {
          u_id: u_id,
        }
      );
      setPrices(response.data.prices);
    } catch (error) {
      console.log("error", error);
    } finally {
      setPricesLoading(false);
    }
  };

  useEffect(() => {
    checkPlan();
    fetchPrices();
    window.scrollTo(0, 0);
  }, []);

  // console.log("active plan", activePlan);

  const yearlySavePct = (() => {
    let best = 0;
    [findStarterPlanPrice, findIndividualPlanPrice, findBusinessPlanPrice].forEach(
      (fn) => {
        const { monthlyPrice, yearlyPrice } = fn(prices) as {
          monthlyPrice: number | null;
          yearlyPrice: number | null;
        };
        if (monthlyPrice && yearlyPrice) {
          const pct = Math.round((1 - yearlyPrice / (monthlyPrice * 12)) * 100);
          if (pct > best) best = pct;
        }
      }
    );
    return best;
  })();

  return (
    <>
      {status === "unauthenticated" && !u_id && <SecondaryHeader />}
      {loading ? (
        <TrLoader label="Loading plans…" size="large" fullHeight />
      ) : (
        <div className={`pv2-root ${firstPurchase ? "pv2-root--embedded" : ""}`}>
          <div className="pv2-glow" aria-hidden="true" />
          {!firstPurchase && (
            <header className="pv2-hero">
              <span className="pv2-pill">Monthly or yearly · upgrade anytime</span>
              <h1 className="pv2-title">
                Pick the plan that
                <br />
                <span className="pv2-grad">grows with you</span>
              </h1>
              <p className="pv2-sub">
                Choose a plan to keep your AI assistant answering customers 24/7.
              </p>
            </header>
          )}

          <div className="pv2-toggle" role="radiogroup" aria-label="Billing period">
            <button
              type="button"
              role="radio"
              aria-checked={!isYearlyPlan}
              className={!isYearlyPlan ? "is-on" : ""}
              onClick={() => setIsYearlyPlan(false)}
            >
              Monthly
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={isYearlyPlan}
              className={isYearlyPlan ? "is-on" : ""}
              onClick={() => setIsYearlyPlan(true)}
            >
              Yearly
              {yearlySavePct > 0 && (
                <span className="pv2-toggle-save">Save {yearlySavePct}%</span>
              )}
            </button>
          </div>

          <div className="pv2-plans">
            <StarterPlanBox
              handleClick={(priceId: string) => handleClick(priceId)}
              prices={prices}
              isYearlyPlan={isYearlyPlan}
              activePlan={activePlan}
              isNextPlan={isNextPlan}
            />
            <IndividualPlanBox
              handleClick={(priceId: string) => handleClick(priceId)}
              prices={prices}
              isYearlyPlan={isYearlyPlan}
              activePlan={activePlan}
              isNextPlan={isNextPlan}
              popular
            />
            <BusinessplanBox
              handleClick={(priceId: string) => handleClick(priceId)}
              prices={prices}
              isYearlyPlan={isYearlyPlan}
              activePlan={activePlan}
              isNextPlan={isNextPlan}
            />
          </div>

          <PricingAddons
            pricing={prices}
            isYearlyPlan={isYearlyPlan}
            handleAddonClick={(priceId: string) => handleAddonClick(priceId)}
            isNextPlan={isNextPlan}
          />
        </div>
      )}
    </>
  );
}

export default PricingWrapperNew;
