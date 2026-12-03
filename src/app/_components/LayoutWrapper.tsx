"use client";

import { SessionProvider } from "next-auth/react";
import React, { useEffect, useState } from "react";
import { UserDetailsDataProvider } from "../_helpers/client/Context/UserDetailsContext";
import { useCookies } from "react-cookie";
import dynamic from "next/dynamic";

/** Reserves the header's 70px on logged-in routes while the header chunk
 * loads, so full-height pages (dashboard) don't jump or leave a gap. */
function HeaderPlaceholder() {
  const p = typeof window !== "undefined" ? window.location.pathname : "";
  const isAppRoute =
    /^\/(chatbot|voicebot|create-first-assistant)/.test(p) ||
    (p.startsWith("/home/") && !/^\/home\/(chat|call)/.test(p));
  if (!isAppRoute) return null;
  return (
    <div
      aria-hidden
      style={{
        height: 70,
        background: "var(--tr-color-bg)",
        borderBottom: "1px solid var(--tr-color-border)",
      }}
    />
  );
}

const AuthHeader = dynamic(() => import("./AuthHeader"), {
  ssr: false,
  loading: HeaderPlaceholder,
});

const LayoutWrapper = ({ children }: { children: React.ReactNode }) => {
  const [path, setPath] = useState("");

  const [cookies, setCookie] = useCookies(["userId"]);

  useEffect(() => {
    setPath(window.location.pathname);
  }, []);

  return (
    <SessionProvider>
      <UserDetailsDataProvider>
        {path !== "/" &&
          path !== "/account/login" &&
          path !== "/account/register" &&
          path !== "/terms" &&
          path !== "/privacy" &&
          !path.match(/^\/blog/) && <AuthHeader />}
        {children}
      </UserDetailsDataProvider>
    </SessionProvider>
  );
};

export default LayoutWrapper;
