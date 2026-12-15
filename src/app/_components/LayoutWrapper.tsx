"use client";

import { SessionProvider } from "next-auth/react";
import React, { useEffect } from "react";
import { UserDetailsDataProvider } from "../_helpers/client/Context/UserDetailsContext";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";

const AuthHeader = dynamic(() => import("./AuthHeader"), {
  ssr: false,
});

/** Marketing pages keep their own look; everything else is the app. */
const isMarketingPath = (path: string) =>
  path === "/" ||
  path === "/terms" ||
  path === "/privacy" ||
  /^\/blog/.test(path);

const LayoutWrapper = ({ children }: { children: React.ReactNode }) => {
  const path = usePathname() || "";
  const marketing = isMarketingPath(path);

  // `tr-app` switches on the app theme (cream page, Quicksand + Nunito Sans)
  useEffect(() => {
    document.body.classList.toggle("tr-app", !marketing);
  }, [marketing]);

  return (
    <SessionProvider>
      <UserDetailsDataProvider>
        {!marketing &&
          path !== "/account/login" &&
          path !== "/account/register" && <AuthHeader />}
        {children}
      </UserDetailsDataProvider>
    </SessionProvider>
  );
};

export default LayoutWrapper;
