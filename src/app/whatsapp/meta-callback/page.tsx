"use client";

import { useEffect, useState } from "react";

/**
 * Meta sends the owner back here after WhatsApp Embedded Signup (our own OAuth dialog,
 * opened by WhatsAppConnect with redirect_uri = this page, in the same tab).
 *
 * The dashboard saved { state, chatbotId, returnUrl } in sessionStorage before leaving.
 * If the state matches, this page sends the one-time code to our server -- which swaps
 * it with this exact redirect_uri -- shows the result and returns to the dashboard.
 * If the page was opened as a popup instead, it hands the code to the opener (same origin).
 */

const PENDING_KEY = "torri-wa-oauth";
const MAX_AGE_MS = 30 * 60 * 1000;

type Pending = { state: string; chatbotId: string; returnUrl: string; at: number };

function readPending(): Pending | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY); // single use
    const p = raw ? (JSON.parse(raw) as Pending) : null;
    if (!p || typeof p.state !== "string" || typeof p.chatbotId !== "string") return null;
    if (!p.at || Date.now() - p.at > MAX_AGE_MS) return null;
    // Only ever return to a page on this site.
    const back = new URL(p.returnUrl, window.location.origin);
    p.returnUrl = back.origin === window.location.origin ? back.toString() : "/chatbot";
    return p;
  } catch {
    return null;
  }
}

export default function MetaCallback() {
  const [text, setText] = useState("Finishing WhatsApp setup…");
  const [kind, setKind] = useState<"busy" | "ok" | "error">("busy");
  const [back, setBack] = useState("/chatbot");

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const code = q.get("code") || "";
    const state = q.get("state") || "";
    const metaError = q.get("error_description") || q.get("error_reason") || q.get("error") || "";
    // Drop the code from the address bar and history right away.
    window.history.replaceState(null, "", window.location.pathname);

    // Popup mode: hand the code to the dashboard window that opened us.
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(
        { type: "TORRI_META_OAUTH", code, state, error: metaError },
        window.location.origin
      );
      setText("Done — you can close this window.");
      setKind("ok");
      setTimeout(() => window.close(), 400);
      return;
    }

    // Same-tab mode.
    const pending = readPending();
    if (!pending || pending.state !== state) {
      setKind("error");
      setText("This WhatsApp setup link has expired. Go back to Torri and press Connect WhatsApp again.");
      return;
    }
    setBack(pending.returnUrl);
    if (!code) {
      setKind("error");
      setText(metaError ? `Meta: ${metaError.slice(0, 200)}` : "WhatsApp setup was cancelled.");
      return;
    }
    (async () => {
      try {
        const r = await fetch("/api/whatsapp/embedded-signup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatbotId: pending.chatbotId,
            code,
            redirectUri: `${window.location.origin}${window.location.pathname}`,
          }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          setKind("error");
          setText(data?.error || "WhatsApp connection failed. Please try again.");
          return;
        }
        setKind("ok");
        setText(
          `WhatsApp connected${data?.phone ? ` — ${data.phone}` : ""}. Your assistant now answers on this number.`
        );
        setTimeout(() => window.location.assign(pending.returnUrl), 2500);
      } catch {
        setKind("error");
        setText("Network error while finishing setup. Please try again.");
      }
    })();
  }, []);

  const color = kind === "error" ? "#ff8a8a" : kind === "ok" ? "#5ee0a0" : "#cfd3ff";
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        background: "#0b0d1a",
        color: "#e8eaff",
        fontFamily: "system-ui, sans-serif",
        padding: 24,
      }}
    >
      <div style={{ maxWidth: 460, textAlign: "center" }}>
        <h1 style={{ fontSize: 20, marginBottom: 12 }}>WhatsApp Business</h1>
        <p data-testid="wa-callback-status" style={{ color, lineHeight: 1.5 }}>
          {text}
        </p>
        {kind !== "busy" && (
          <a href={back} style={{ color: "#8fa2ff", display: "inline-block", marginTop: 16 }}>
            Back to Torri
          </a>
        )}
      </div>
    </main>
  );
}
