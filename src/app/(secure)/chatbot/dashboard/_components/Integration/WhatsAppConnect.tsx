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
// Must be listed exactly in the Meta app's Valid OAuth redirect URIs.
const CALLBACK_PATH = "/whatsapp/meta-callback";
// Same key in /whatsapp/meta-callback/page.tsx.
const PENDING_KEY = "torri-wa-oauth";

type Status = {
  connected: boolean;
  phone?: string;
  verified_name?: string;
  quality_rating?: string;
  unavailable?: string;
  last_error?: string;
};

type SessionInfo = { waba_id?: string; phone_number_id?: string; business_id?: string };

const QUALITY: Record<string, string> = { GREEN: "High quality", YELLOW: "Medium quality", RED: "Low quality" };

export default function WhatsAppConnect({ chatbotId }: { chatbotId: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<"" | "popup" | "finishing" | "disconnecting">("");
  const [error, setError] = useState<string>("");
  const sessionInfo = useRef<SessionInfo>({});
  const lastEvent = useRef<string>("");
  const pendingState = useRef<string>("");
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

  // Our callback page (/whatsapp/meta-callback) hands back the one-time code. It may
  // arrive twice (opener message + BroadcastChannel); the state check takes it once.
  const finishRef = useRef<(code: string, redirectUri: string) => void>(() => {});
  useEffect(() => {
    const onOAuth = (p: any) => {
      if (p?.type !== "TORRI_META_OAUTH") return;
      if (!pendingState.current || p.state !== pendingState.current) return;
      pendingState.current = "";
      if (!p.code) {
        setBusy("");
        setError(p.error ? `Meta: ${String(p.error).slice(0, 200)}` : "WhatsApp setup was cancelled.");
        return;
      }
      finishRef.current(String(p.code), `${window.location.origin}${CALLBACK_PATH}`);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin === window.location.origin) onOAuth(event.data);
    };
    window.addEventListener("message", onMessage);
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel("torri-meta-oauth");
      channel.onmessage = (event) => onOAuth(event.data);
    } catch {
      /* very old browser: the opener message still works */
    }
    return () => {
      window.removeEventListener("message", onMessage);
      channel?.close();
    };
  }, []);

  const finish = async (code: string, redirectUri: string) => {
    setBusy("finishing");
    // The ids event and the code callback can arrive in either order. If the ids never
    // come, the server finds them from what the customer granted in this signup.
    for (let i = 0; i < 30 && !sessionInfo.current.phone_number_id; i++) {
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
          redirectUri,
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

  finishRef.current = finish;

  const connect = () => {
    setError("");
    // Our own Meta dialog with one fixed redirect_uri (not FB.login): a code from the SDK
    // popup is tied to a redirect_uri Meta never tells us, so the server can't swap it
    // (error 100 / 36008). It runs in this same tab (no popup: no blockers, no lost
    // opener); /whatsapp/meta-callback finishes the connection and comes back here.
    const redirectUri = `${window.location.origin}${CALLBACK_PATH}`;
    const state =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const params = new URLSearchParams({
      client_id: APP_ID,
      config_id: CONFIG_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      override_default_response_type: "true",
      state,
      extras: JSON.stringify({ setup: {}, featureType: "", sessionInfoVersion: "3" }),
    });
    try {
      sessionStorage.setItem(
        PENDING_KEY,
        JSON.stringify({ state, chatbotId, returnUrl: window.location.href, at: Date.now() })
      );
    } catch {
      setError("Your browser blocked site storage, which WhatsApp setup needs. Allow it and try again.");
      return;
    }
    setBusy("popup");
    window.location.assign(`https://www.facebook.com/${SDK_VERSION}/dialog/oauth?${params.toString()}`);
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

  const steps = [
    { t: "Log in with Facebook", d: "Meta opens a short sign-up window" },
    { t: "Pick or add your number", d: "Verify it with a code" },
    { t: "Done, your assistant is live", d: "About 2 minutes in total" },
  ];

  return (
    <section className={`wa-connect wa-hero ${connected ? "is-connected" : ""}`} data-testid="wa-connect">
      <div className="wa-hero__main">
        <div className="wa-hero__head">
          <span className="wa-hero__icon">
            <Image src={whatsAppIcon} alt="WhatsApp" width={30} height={30} />
          </span>
          <div>
            <div className="wa-hero__name">WhatsApp Business</div>
            <span className="wa-hero__badge">{connected ? "Live" : "Official · Recommended"}</span>
          </div>
        </div>
        <p className="wa-hero__text">
          {connected
            ? "Your assistant answers customers on this number. It saves leads and books visits, and you see every chat in Live activity."
            : "Put your assistant on your own business number. Customers chat on WhatsApp; the assistant answers, saves leads and books visits, and you see every chat in Live activity."}
        </p>

        {connected && (
          <div className="wa-connect__number wa-hero__number" data-testid="wa-connect-number">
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

        <div className="wa-hero__cta">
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
              <button className="wa-hero__btn wa-hero__btn--ghost" disabled={!!busy}>
                {busy === "disconnecting" ? <Spin size="small" /> : "Disconnect"}
              </button>
            </Popconfirm>
          ) : (
            <button
              className="wa-hero__btn"
              onClick={connect}
              disabled={!!busy || !configured}
              data-testid="wa-connect-btn"
              title={configured ? "" : "WhatsApp signup isn't configured on this server yet"}
            >
              {busy === "popup" ? "Waiting for Meta…" : busy === "finishing" ? "Connecting…" : "Connect WhatsApp"}
            </button>
          )}
        </div>

        {!connected && !configured && (
          <div className="wa-connect__note wa-hero__note">Coming soon. WhatsApp signup is being enabled for this workspace.</div>
        )}
        {!connected && configured && status?.unavailable && (
          <div className="wa-connect__note wa-hero__note">{status.unavailable}</div>
        )}
        {error && (
          <div className="wa-connect__error wa-hero__note" role="alert" data-testid="wa-connect-error">
            {error}
          </div>
        )}
      </div>

      {!connected && (
        <ol className="wa-hero__steps">
          {steps.map((s, i) => (
            <li key={s.t}>
              <span className="wa-hero__n">{i + 1}</span>
              <span>
                <span className="wa-hero__st">{s.t}</span>
                <span className="wa-hero__sd">{s.d}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
