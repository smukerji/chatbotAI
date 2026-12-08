"use client";
import { useEffect, useRef, useState } from "react";
import { Code2, Database, Plug, X } from "lucide-react";

/// One crawl per bot per page load, even if React mounts the effect twice.
const startedCrawls = new Set<string>();

type Phase = "idle" | "crawling" | "done" | "error";

type Props = {
  chatbotId: string;
  userId: string;
  botName: string;
  onOpenPanel: (key: string) => void;
};

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * Shown once, right after the Quick create form sends the user here with
 * ?justCreated=1[&learnFrom=<url>]. Confirms the bot is live and, if a website
 * was given, crawls it in the background (home/fetch-links/api, same resume
 * loop as the Website source tab) and adds each batch to this bot through
 * api/ingest-crawl, so answers improve while the user is already chatting.
 */
export default function JustCreatedBanner({ chatbotId, userId, botName, onOpenPanel }: Props) {
  const [visible, setVisible] = useState(false);
  const [learnFrom, setLearnFrom] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [pages, setPages] = useState(0);
  const [pending, setPending] = useState(0);
  const [note, setNote] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("justCreated") !== "1") return;
    const url = sp.get("learnFrom") || "";
    setVisible(true);
    setLearnFrom(url);

    /// drop the one-time params so a refresh doesn't start a second crawl
    sp.delete("justCreated");
    sp.delete("learnFrom");
    window.history.replaceState(null, "", `${window.location.pathname}?${sp.toString()}`);

    if (url && chatbotId && userId && !startedCrawls.has(chatbotId)) {
      startedCrawls.add(chatbotId);
      learn(url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatbotId, userId]);

  async function learn(sourceURL: string) {
    const safeSet = (fn: () => void) => mounted.current && fn();
    safeSet(() => setPhase("crawling"));

    const MAX_BATCHES = 10;
    let pendingUrls: string[] = [];
    let visitedUrls: string[] = [];
    let learned = 0;

    try {
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const res = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}home/fetch-links/api`, {
          method: "POST",
          headers: { accept: "application/json", cache: "no-store" },
          body: JSON.stringify({ sourceURL, chatbotId, userId, pendingUrls, visitedUrls, crawledCount: learned }),
        });

        if (!res.ok) {
          if (learned > 0) {
            safeSet(() => setNote(`Stopped after ${learned} pages — you can add more from Sources.`));
            break;
          }
          throw new Error(`We couldn't read ${hostOf(sourceURL)} (error ${res.status}).`);
        }

        const data = await res.json();
        if (data?.error) {
          /// e.g. the plan's crawl limit; earlier batches are already saved
          if (learned === 0) throw new Error(data.error);
          safeSet(() => setNote(data.error));
          break;
        }

        const links: any[] = (data?.fetchedLinks ?? []).filter((l: any) => l?.cleanedText?.length > 0);
        if (links.length > 0) {
          const ingest = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}api/ingest-crawl`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId, chatbotId, crawledList: links, updateChatbot: true }),
          });
          if (!ingest.ok) {
            const err = await ingest.json().catch(() => ({}));
            throw new Error(err?.error || "Saving the website content failed.");
          }
          learned += links.length;
          safeSet(() => setPages(learned));
        }

        if (!data?.partial) break;
        pendingUrls = data?.pendingUrls ?? [];
        visitedUrls = data?.visitedUrls ?? [];
        safeSet(() => setPending(pendingUrls.length));
        if (pendingUrls.length === 0) break;
      }

      if (learned === 0) {
        throw new Error(`No readable pages were found on ${hostOf(sourceURL)}.`);
      }
      safeSet(() => {
        setPending(0);
        setPhase("done");
      });
    } catch (e: any) {
      safeSet(() => {
        setNote(e?.message || "Something went wrong while reading your website.");
        setPhase(learned > 0 ? "done" : "error");
      });
    }
  }

  if (!visible) return null;

  const host = learnFrom ? hostOf(learnFrom) : "";
  const progress =
    phase === "done" ? 100 : pages + pending > 0 ? Math.max(8, Math.round((pages / (pages + pending)) * 100)) : 8;

  return (
    <div className="a-justcreated" role="status">
      <div className="a-jc-row">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true" className="a-jc-check">
          <path d="M20 6 9 17l-5-5" />
        </svg>
        <span className="a-jc-text">
          <b>{botName} is live.</b>{" "}
          {phase === "crawling"
            ? "Try asking it something — it keeps learning from your website while you chat."
            : "Try asking it something in the chat below."}
        </span>
        <button className="a-jc-close" aria-label="Dismiss" onClick={() => setVisible(false)}>
          <X size={16} />
        </button>
      </div>

      {host && (
        <div className="a-jc-learn">
          <div className="a-jc-learn-head">
            <span>
              {phase === "crawling" && <>Learning from {host}</>}
              {phase === "done" && <>Learned from {host}</>}
              {phase === "error" && <>Couldn&apos;t learn from {host}</>}
            </span>
            <span className="a-jc-count">{pages} {pages === 1 ? "page" : "pages"}</span>
          </div>
          {phase !== "error" && (
            <div className="a-jc-bar" aria-hidden="true">
              <div className={`a-jc-fill${phase === "crawling" ? " a-jc-active" : ""}`} style={{ width: `${progress}%` }} />
            </div>
          )}
          {phase === "crawling" && <span className="a-jc-hint">Keep this tab open until it finishes.</span>}
          {note && <span className={phase === "error" ? "a-jc-err" : "a-jc-hint"}>{note}</span>}
        </div>
      )}

      <div className="a-jc-next">
        <span>Next (optional):</span>
        <button onClick={() => onOpenPanel("embedSite")}>
          <Code2 size={14} /> Add it to your website
        </button>
        <button onClick={() => onOpenPanel("sources")}>
          <Database size={14} /> Upload documents or FAQs
        </button>
        <button onClick={() => onOpenPanel("integrations")}>
          <Plug size={14} /> Connect WhatsApp, Shopify &amp; more
        </button>
      </div>
    </div>
  );
}
