"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Popconfirm, Spin, message } from "antd";
import whatsAppIcon from "../../../../../../../public/svgs/whatsapp-icon.svg";
import "./whatsapp-connect.scss";

/**
 * Official WhatsApp connection through Meta Embedded Signup.
 *
 * The owner clicks Connect, Meta's popup lets them log in, pick or create their
 * business and verify their own number. Meta hands this page a one-time code plus
 * the WhatsApp account and number ids; the server (never the browser) turns the code
 * into the business's token, registers the number and starts routing its messages to
 * this assistant. Nothing to copy or paste.
 */

const APP_ID = process.env.NEXT_PUBLIC_META_APP_ID || "";
const CONFIG_ID = process.env.NEXT_PUBLIC_META_ES_CONFIG_ID || "";
const SDK_VERSION = process.env.NEXT_PUBLIC_META_GRAPH_VERSION || "v21.0";
const API = "/api/whatsapp/embedded-signup";

type Status = {
  connected: boolean;
  phone?: string;
  verified_name?: string;
  quality_rating?: string;
  unavailable?: string;
  last_error?: string;
};

type SessionInfo = { waba_id?: string; phone_number_id?: string; business_id?: string };

declare global {
  interface Window {
    FB?: any;
    fbAsyncInit?: () => void;
  }
}

let sdkPromise: Promise<any> | null = null;

/** Load and init Meta's JS SDK once per page. */
function loadFacebookSdk(): Promise<any> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.FB) return Promise.resolve(window.FB);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId: APP_ID, autoLogAppEvents: true, xfbml: false, version: SDK_VERSION });
      resolve(window.FB);
    };
    const script = document.createElement("script");
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error("Could not load Meta's sign-in. Check your connection or ad-blocker."));
    };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

const QUALITY: Record<string, string> = { GREEN: "High quality", YELLOW: "Medium quality", RED: "Low quality" };

export default function WhatsAppConnect({ chatbotId }: { chatbotId: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<"" | "popup" | "finishing" | "disconnecting">("");
  const [error, setError] = useState<string>("");
  const sessionInfo = useRef<SessionInfo>({});
  const lastEvent = useRef<string>("");
  const configured = !!APP_ID && !!CONFIG_ID;

  const refresh = useCallback(async () => {
    try {
      const r = await fetch(`${API}?chatbotId=${encodeURIComponent(chatbotId)}`, { cache: "no-store" });
      const data = await r.json();
      setStatus(r.ok ? data : { connected: false, unavailable: data?.error });
    } catch {
      setStatus({ connected: false });
    }
  }, [chatbotId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Meta posts the new account + number ids to this window when the owner finishes.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      let host = "";
      try {
        host = new URL(event.origin).hostname;
      } catch {
        return;
      }
      if (host !== "facebook.com" && !host.endsWith(".facebook.com")) return;
      let data: any;
      try {
        data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }
      if (data?.type !== "WA_EMBEDDED_SIGNUP") return;
      lastEvent.current = String(data.event || "");
      // Ids only, never the code — safe to leave in the console for support.
      console.info("[whatsapp-connect] Meta event:", lastEvent.current, Object.keys(data.data || {}).join(","));
      if (String(data.event || "").startsWith("FINISH")) {
        sessionInfo.current = {
          waba_id: data.data?.waba_id,
          phone_number_id: data.data?.phone_number_id,
          business_id: data.data?.business_id,
        };
      } else if (data.event === "CANCEL") {
        const step = data.data?.current_step ? ` (stopped at: ${data.data.current_step})` : "";
        setError(`WhatsApp setup was closed before it finished${step}.`);
      } else if (data.event === "ERROR") {
        setError(data.data?.error_message || "Meta reported an error during setup.");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const finish = async (code: string, pageUrl: string) => {
    setBusy("finishing");
    // The ids event and the code callback can arrive in either order. If the ids never
    // come, the server finds them from what the customer granted in this signup.
    for (let i = 0; i < 100 && !sessionInfo.current.phone_number_id; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const info = sessionInfo.current;
    if (!info.phone_number_id) {
      console.info("[whatsapp-connect] no ids from Meta (last event:", lastEvent.current || "none", ") — server will look them up");
    }
    try {
      const r = await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatbotId,
          code,
          wabaId: info.waba_id,
          phoneNumberId: info.phone_number_id,
          businessId: info.business_id,
          pageUrl,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setError(data?.error || "WhatsApp connection failed. Please try again.");
      } else {
        setStatus(data);
        message.success("WhatsApp connected — your assistant now answers on this number.");
      }
    } catch {
      setError("Network error while finishing setup. Please try again.");
    } finally {
      setBusy("");
    }
  };

  const connect = async () => {
    setError("");
    sessionInfo.current = {};
    lastEvent.current = "";
    setBusy("popup");
    let FB: any;
    try {
      FB = await loadFacebookSdk();
    } catch (e: any) {
      setBusy("");
      setError(e?.message || "Could not load Meta's sign-in.");
      return;
    }
    // Meta may tie the code to the page that opened the popup; the server needs it to
    // swap the code (see engine _exchange_code).
    const pageUrl = window.location.href;
    // FB.login needs a plain (non-async) callback.
    FB.login(
      (response: any) => {
        const code = response?.authResponse?.code;
        if (code) {
          finish(code, pageUrl);
        } else {
          setBusy("");
          setError((prev) => prev || "WhatsApp setup was cancelled.");
        }
      },
      {
        config_id: CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {} },
      }
    );
  };

  const disconnect = async () => {
    setBusy("disconnecting");
    setError("");
    try {
      const r = await fetch(`${API}?chatbotId=${encodeURIComponent(chatbotId)}`, { method: "DELETE" });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) setError(data?.error || "Could not disconnect.");
      else {
        message.success("WhatsApp disconnected.");
        await refresh();
      }
    } finally {
      setBusy("");
    }
  };

  const connected = !!status?.connected;

  return (
    <div className={`wa-connect ${connected ? "is-connected" : ""}`} data-testid="wa-connect">
      <div className="wa-connect__head">
        <div className="wa-connect__icon">
          <Image src={whatsAppIcon} alt="WhatsApp" width={26} height={26} />
        </div>
        <div className="wa-connect__title">
          <div className="wa-connect__name">
            WhatsApp Business
            <span className="wa-connect__badge">{connected ? "Live" : "Official · Recommended"}</span>
          </div>
          <div className="wa-connect__sub">
            {connected
              ? "Your assistant answers customers on this number."
              : "Connect your own business number in about 2 minutes — log in with Facebook, verify your number, done."}
          </div>
        </div>
        <div className="wa-connect__cta">
          {status === null ? (
            <Spin size="small" />
          ) : connected ? (
            <Popconfirm
              title="Disconnect WhatsApp?"
              description="Your assistant will stop answering on this number."
              okText="Disconnect"
              okButtonProps={{ danger: true }}
              onConfirm={disconnect}
            >
              <button className="wa-connect__btn wa-connect__btn--ghost" disabled={!!busy}>
                {busy === "disconnecting" ? <Spin size="small" /> : "Disconnect"}
              </button>
            </Popconfirm>
          ) : (
            <button
              className="wa-connect__btn"
              onClick={connect}
              disabled={!!busy || !configured}
              data-testid="wa-connect-btn"
              title={configured ? "" : "WhatsApp signup isn't configured on this server yet"}
            >
              {busy === "popup" ? "Waiting for Meta…" : busy === "finishing" ? "Connecting…" : "Connect WhatsApp"}
            </button>
          )}
        </div>
      </div>

      {connected && (
        <div className="wa-connect__number" data-testid="wa-connect-number">
          <span className="wa-connect__dot" />
          <strong>{status?.phone || "Connected number"}</strong>
          {status?.verified_name && <span className="wa-connect__vname">{status.verified_name}</span>}
          {status?.quality_rating && QUALITY[status.quality_rating] && (
            <span className={`wa-connect__quality q-${status.quality_rating.toLowerCase()}`}>
              {QUALITY[status.quality_rating]}
            </span>
          )}
        </div>
      )}

      {!connected && !configured && (
        <div className="wa-connect__note">Coming soon — WhatsApp signup is being enabled for this workspace.</div>
      )}
      {!connected && configured && status?.unavailable && (
        <div className="wa-connect__note">{status.unavailable}</div>
      )}
      {error && (
        <div className="wa-connect__error" role="alert" data-testid="wa-connect-error">
          {error}
        </div>
      )}
    </div>
  );
}
