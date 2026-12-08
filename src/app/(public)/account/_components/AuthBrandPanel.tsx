import React from "react";
import Image from "next/image";
import torriLogo from "../../../../../public/svgs/lucifer-ai-logo-white.svg";

type Props = {
  variant?: "login" | "register";
};

const COPY = {
  login: {
    lead: "Your business,",
    accent: "answering 24/7",
    sub: "AI assistants that learn your website, book appointments and capture leads — on your site, WhatsApp and phone.",
  },
  register: {
    lead: "Launch an assistant",
    accent: "in under a minute",
    sub: "Point Torri at your website and get an assistant that answers questions, books appointments and captures leads.",
  },
};

/** Left-hand brand panel shared by the login and register screens. Purely decorative. */
function AuthBrandPanel({ variant = "login" }: Props) {
  const copy = COPY[variant];

  return (
    <aside className="auth-v2__brand">
      <span className="auth-v2__orb auth-v2__orb--blue" aria-hidden="true" />
      <span className="auth-v2__orb auth-v2__orb--orange" aria-hidden="true" />

      <a className="auth-v2__logo" href="/" aria-label="Torri home">
        <Image src={torriLogo} alt="Torri" priority />
      </a>

      <div className="auth-v2__pitch">
        <h2>
          {copy.lead}
          <br />
          <span className="auth-v2__gradient-text">{copy.accent}</span>
        </h2>
        <p>{copy.sub}</p>
      </div>

      <div className="auth-v2__chat" aria-hidden="true">
        <div className="auth-v2__bubble auth-v2__bubble--user">
          Do you have a table for 4 tonight?
        </div>
        <div className="auth-v2__bubble auth-v2__bubble--bot">
          Yes! 7:30pm is free — shall I book it?
        </div>
        <div className="auth-v2__confirm">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
          Booking confirmed
        </div>
      </div>

      <ul className="auth-v2__chips">
        <li>
          <span className="auth-v2__dot" aria-hidden="true" />
          Answers 24/7
        </li>
        <li>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="4" width="18" height="18" rx="2" />
            <path d="M16 2v4M8 2v4M3 10h18" />
          </svg>
          Books appointments
        </li>
        <li>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M19 8v6M22 11h-6" />
          </svg>
          Captures leads
        </li>
        <li className="auth-v2__chip--wide">Website · WhatsApp · Voice</li>
      </ul>
    </aside>
  );
}

export default AuthBrandPanel;
