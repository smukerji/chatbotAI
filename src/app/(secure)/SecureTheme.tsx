"use client";

import { ConfigProvider, theme } from "antd";
import React from "react";

export default function SecureTheme({ children }: { children: React.ReactNode }) {
  return (
    <ConfigProvider
      theme={{
        algorithm: theme.darkAlgorithm,
        token: {
          colorPrimary: "#2E58EA",
          colorBgBase: "#0B0E1A",
          colorBgLayout: "#0B0E1A",
          colorBgContainer: "#11162C",
          colorBgElevated: "#171B2C",
          colorBorder: "rgba(255,255,255,0.12)",
          colorBorderSecondary: "rgba(255,255,255,0.08)",
          colorText: "#E3E5F0",
          colorTextSecondary: "#9FA5C9",
          colorTextTertiary: "#8187A8",
          colorTextPlaceholder: "#696E89",
          colorSuccess: "#34D399",
          colorWarning: "#FFB454",
          colorError: "#F87171",
          borderRadius: 10,
        },
      }}
    >
      <div className="tr-secure-root">{children}</div>
    </ConfigProvider>
  );
}
