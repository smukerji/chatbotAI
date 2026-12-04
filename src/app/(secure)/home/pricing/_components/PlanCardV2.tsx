import React from "react";

export type PlanIcon = "seed" | "bolt" | "building";

type Props = {
  name: string;
  tagline: string;
  icon: PlanIcon;
  tone: "green" | "blue" | "orange";
  monthlyPrice: number | null;
  yearlyPrice: number | null;
  isYearlyPlan: boolean;
  features: string[];
  isActive: boolean;
  isCancelled: boolean;
  popular?: boolean;
  onSelect: () => void;
};

const ICONS: Record<PlanIcon, React.ReactNode> = {
  seed: <path d="M12 22V12M12 12C12 7 8 4 3 4c0 5 4 8 9 8zM12 12c0-4 3-7 8-7 0 4-3 7-8 7z" />,
  bolt: <path d="M13 2 3 14h9l-1 8 10-12h-9z" />,
  building: (
    <path d="M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M9 17h1M14 17h1" />
  ),
};

export function formatPrice(n: number | null) {
  if (n === null || n === undefined || Number.isNaN(n)) return null;
  return Number.isInteger(n) ? n.toLocaleString() : n.toFixed(2);
}

export default function PlanCardV2({
  name,
  tagline,
  icon,
  tone,
  monthlyPrice,
  yearlyPrice,
  isYearlyPlan,
  features,
  isActive,
  isCancelled,
  popular,
  onSelect,
}: Props) {
  const price = isYearlyPlan ? yearlyPrice : monthlyPrice;
  const priceText = formatPrice(price);
  const yearlySaving =
    isYearlyPlan && monthlyPrice && yearlyPrice
      ? Math.round(monthlyPrice * 12 - yearlyPrice)
      : 0;
  const perMonth =
    isYearlyPlan && yearlyPrice ? formatPrice(Math.round((yearlyPrice / 12) * 100) / 100) : null;

  let ctaLabel = `Get ${name}`;
  if (isCancelled) ctaLabel = "Cancelled";
  else if (isActive) ctaLabel = "Current plan";

  const card = (
    <article
      className={`pv2-card pv2-tone-${tone} ${popular ? "is-popular" : ""} ${
        isActive ? "is-current" : ""
      }`}
    >
      {popular && <span className="pv2-badge">★ Most popular</span>}
      {isActive && !popular && <span className="pv2-badge pv2-badge--current">Current plan</span>}
      <header className="pv2-card-head">
        <span className="pv2-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            {ICONS[icon]}
          </svg>
        </span>
        <div>
          <h3 className="pv2-card-name">{name}</h3>
          <p className="pv2-card-tag">{isActive ? "Your current plan" : tagline}</p>
        </div>
      </header>

      <div className="pv2-price">
        {priceText !== null ? (
          <>
            <span className="pv2-price-num">${priceText}</span>
            <span className="pv2-price-per">/{isYearlyPlan ? "yr" : "mo"}</span>
          </>
        ) : (
          <span className="pv2-price-na">Price unavailable</span>
        )}
      </div>
      {isYearlyPlan && perMonth && (
        <p className="pv2-price-note">
          ≈ ${perMonth}/mo billed yearly
          {yearlySaving > 0 && <span className="pv2-save"> · save ${yearlySaving.toLocaleString()}</span>}
        </p>
      )}

      <ul className="pv2-features">
        {features.map((f) => (
          <li key={f}>
            <span className="pv2-check" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12.5 10 17 19 7" />
              </svg>
            </span>
            {f}
          </li>
        ))}
      </ul>

      <button
        type="button"
        className={`pv2-cta ${popular && !isActive ? "pv2-cta--shine" : ""}`}
        onClick={isActive || isCancelled ? undefined : onSelect}
        disabled={isActive || isCancelled}
        title={isCancelled ? "Cancelled" : isActive ? "Active Plan" : undefined}
      >
        {ctaLabel}
      </button>
    </article>
  );

  return popular ? <div className="pv2-popular-ring">{card}</div> : card;
}
