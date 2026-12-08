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
    sessionInfo.current = {};
    lastEvent.current = "";
    // Our own Meta dialog with one fixed redirect_uri (not FB.login): a code from the SDK
    // popup is tied to a redirect_uri Meta never tells us, so the server can't swap it
    // (error 100 / 36008). With an explicit one, the swap uses exactly the same address.
    const redirectUri = `${window.location.origin}${CALLBACK_PATH}`;
    const state =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingState.current = state;
    const params = new URLSearchParams({
      client_id: APP_ID,
      config_id: CONFIG_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      override_default_response_type: "true",
      state,
      extras: JSON.stringify({ setup: {}, featureType: "", sessionInfoVersion: "3" }),
    });
    const w = 640;
    const h = 760;
    const left = Math.max(0, window.screenX + (window.outerWidth - w) / 2);
    const top = Math.max(0, window.screenY + (window.outerHeight - h) / 2);
    // Opened straight from the click (no await before it) so pop-up blockers allow it.
    const popup = window.open(
      `https://www.facebook.com/${SDK_VERSION}/dialog/oauth?${params.toString()}`,
      "torri-wa-signup",
      `popup=yes,width=${w},height=${h},left=${left},top=${top}`
    );
    if (!popup) {
      pendingState.current = "";
      setError("Your browser blocked Meta's window. Allow pop-ups for this site and try again.");
      return;
    }
    setBusy("popup");
    // If the owner closes Meta's window, let them try again. A code that still arrives
    // later (pendingState is kept) is handled normally.
    const timer = window.setInterval(() => {
      if (popup.closed) {
        window.clearInterval(timer);
        window.setTimeout(() => setBusy((b) => (b === "popup" ? "" : b)), 1500);
      }
    }, 800);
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
