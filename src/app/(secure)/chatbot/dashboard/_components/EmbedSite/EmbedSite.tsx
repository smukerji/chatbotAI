import { message } from "antd";
import React, { useContext } from "react";
import "./embed-site.scss";
import CustomModal from "../CustomModal/CustomModal";
import { useRouter } from "next/navigation";
import { CreateBotContext } from "../../../../../_helpers/client/Context/CreateBotContext";

const PLACES = [
  { k: "WP", name: "WordPress", how: "Appearance → Theme File Editor → footer, or any “Insert headers and footers” plugin." },
  { k: "SH", name: "Shopify", how: "Online Store → Themes → Edit code → theme.liquid, just before </body>." },
  { k: "WX", name: "Wix / Squarespace", how: "Settings → Custom code → add to the body end of all pages." },
  { k: "</>", name: "Any HTML site", how: "Paste it just before the closing </body> tag on every page." },
];

function EmbedSite({ chatbotId, chatbotName, isPlanNotification, setIsPlanNotification }: any) {
  const router = useRouter();
  const botContext: any = useContext(CreateBotContext);
  const base = process.env.NEXT_PUBLIC_WEBSITE_URL;

  const script = `<script
    src="${base}embed-bot.js"
    chatbotID=${chatbotId}
    ></script>`;

  const iframe = ` <iframe src="${base}embed-bot?chatbotID=${chatbotId}&source=web"
  width="100%"
  style="height: 100%; min-height: 700px"
  frameborder="0"
  allow="microphone; autoplay"
></iframe>`;

  const shareLink = `${base}embed-bot?chatbotID=${chatbotId}&source=web`;
  const shortLink = shareLink.replace(/^https?:\/\//, "");
  const name = chatbotName || "Your assistant";

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success(`${what} copied`);
    } catch (err: any) {
      message.error("Could not copy. Select the text and copy it by hand.");
    }
  };

  const mailto =
    "mailto:?subject=" +
    encodeURIComponent(`Add our ${name} chat to the website`) +
    "&body=" +
    encodeURIComponent(
      `Hi,\n\nPlease paste this just before the closing </body> tag on every page of our website:\n\n${script}\n\nThanks!`
    );

  return (
    <div className="emebed-site-container ev2">
      <CustomModal
        open={isPlanNotification}
        setOpen={setIsPlanNotification}
        header={"Upgrade Now to create new Chatbots!"}
        content={"Upgrade now to access your chatbots!"}
        footer={
          <button
            onClick={() => {
              router.push("/home/pricing");
            }}
          >
            Upgrade Now
          </button>
        }
      />

      <section className="ev2-top">
        {/* ---------- chat bubble ---------- */}
        <article className="ev2-card">
          <div className="ev2-preview ev2-preview--site">
            <div className="ev2-site">
              <div className="ev2-site__bar">
                <span />
                <span />
                <span />
              </div>
              <div className="ev2-site__body">
                <span className="ev2-skel ev2-skel--w60" />
                <span className="ev2-skel ev2-skel--w40" />
                <span className="ev2-skel ev2-skel--w75" />
              </div>
              <span className="ev2-bubble" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </span>
            </div>
            <span className="ev2-badge">Most popular</span>
          </div>
          <div className="ev2-body">
            <h2 className="ev2-title">Chat bubble</h2>
            <p className="ev2-sub">A floating button in the corner of every page.</p>
            <pre className="ev2-code">
              <code>{script}</code>
            </pre>
            <div className="ev2-actions">
              <button className="ev2-btn" onClick={() => copy(script, "Script")}>
                Copy script
              </button>
              <a className="ev2-btn ev2-btn--soft" href={mailto}>
                Email to developer
              </a>
            </div>
          </div>
        </article>

        {/* ---------- full page ---------- */}
        <article className="ev2-card">
          <div className="ev2-preview ev2-preview--chat">
            <div className="ev2-chat">
              <div className="ev2-chat__head">{name}</div>
              <div className="ev2-chat__body">
                <span className="ev2-msg">Hello! How can I help?</span>
                <span className="ev2-msg ev2-msg--me">What are your opening hours?</span>
              </div>
            </div>
          </div>
          <div className="ev2-body">
            <h2 className="ev2-title">Full-page chat</h2>
            <p className="ev2-sub">The whole chat inside a page or app screen (iframe).</p>
            <pre className="ev2-code">
              <code>{iframe.trim()}</code>
            </pre>
            <div className="ev2-actions">
              <button className="ev2-btn" onClick={() => copy(iframe, "Iframe")}>
                Copy iframe
              </button>
              <a className="ev2-btn ev2-btn--soft" href={shareLink} target="_blank" rel="noopener noreferrer">
                Preview
              </a>
            </div>
          </div>
        </article>
      </section>

      <section className="ev2-bottom">
        <div className="ev2-card ev2-mini">
          <span className="ev2-mini__icon ev2-mini__icon--blue" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
              <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
            </svg>
          </span>
          <h3 className="ev2-mini__title">Share a link</h3>
          <p className="ev2-sub">No website? Send customers this chat link.</p>
          <div className="ev2-link">
            <span title={shareLink}>{shortLink}</span>
            <button onClick={() => copy(shareLink, "Link")}>Copy</button>
          </div>
        </div>

        <div className="ev2-card ev2-mini">
          <span className="ev2-mini__icon ev2-mini__icon--mint" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M16 18l6-6-6-6M8 6l-6 6 6 6" />
            </svg>
          </span>
          <h3 className="ev2-mini__title">Where to paste it</h3>
          <ul className="ev2-places">
            {PLACES.map((p) => (
              <li key={p.k}>
                <span className="ev2-places__k">{p.k}</span>
                <span>
                  <b>{p.name}</b>
                  <span>{p.how}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="ev2-make">
          <h3 className="ev2-make__title">Make it yours</h3>
          <p>Colours, greeting, suggested questions and bubble position.</p>
          <button onClick={() => botContext?.handleChange("editChatbot")("settings")}>Customise the widget →</button>
        </div>
      </section>
    </div>
  );
}

export default EmbedSite;
