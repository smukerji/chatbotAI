"use client";

import { LoadingOutlined } from "@ant-design/icons";
import { Spin } from "antd";
import React from "react";

type Props = {
  label?: string;
  size?: "small" | "default" | "large";
  fullHeight?: boolean;
};

export default function TrLoader({ label, size = "default", fullHeight = false }: Props) {
  const fontSize = size === "large" ? 36 : size === "small" ? 16 : 24;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        padding: 24,
        width: "100%",
        minHeight: fullHeight ? "60vh" : undefined,
        color: "var(--tr-color-muted)",
        fontSize: 13,
      }}
    >
      <Spin indicator={<LoadingOutlined style={{ fontSize, color: "var(--tr-color-primary-hover)" }} spin />} />
      {label ? <span>{label}</span> : null}
    </div>
  );
}
