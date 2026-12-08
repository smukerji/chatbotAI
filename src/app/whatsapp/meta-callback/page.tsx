"use client";

import { useEffect, useState } from "react";

/**
 * Meta sends the owner back here after WhatsApp Embedded Signup (our own OAuth dialog,
 * opened by WhatsAppConnect with redirect_uri = this page). We hand the one-time code to
 * the dashboard window that opened the popup -- same origin only -- and close.
 * The code is swapped for a token on the server with this exact redirect_uri.
 */
export default function MetaCallback() {
  const [text, setText] = useState("Finishing WhatsApp setup…");

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const payload = {
      type: "TORRI_META_OAUTH",
      code: q.get("code") || "",
      state: q.get("state") || "",
      error: q.get("error_description") || q.get("error_reason") || q.get("error") || "",
    };
    // Drop the code from the address bar and history right away.
    window.history.replaceState(null, "", window.location.pathname);
    // Facebook's pages may cut window.opener (COOP), so also use a same-origin channel.
    let delivered = false;
    try {
      const channel = new BroadcastChannel("torri-meta-oauth");
      channel.postMessage(payload);
      channel.close();
      delivered = true;
    } catch {
      /* very old browser */
    }
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
      delivered = true;
    }
    if (delivered) {
      setText("Done — you can close this window.");
      setTimeout(() => window.close(), 400);
    } else {
      setText("Please go back to the Torri tab and press Connect WhatsApp again.");
    }
  }, []);

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 32, textAlign: "center" }}>
      <p>{text}</p>
    </main>
  );
}
