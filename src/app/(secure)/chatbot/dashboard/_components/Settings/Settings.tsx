import React, { useContext } from "react";
import { CreateBotContext } from "../../../../../_helpers/client/Context/CreateBotContext";
import General from "./_components/general/General";
import "./../Settings/settings.scss";
import "./settings-v2.scss";
import Model from "./_components/model/Model";
import ChatInterface from "./_components/chatInterface/ChatInterface";
import Security from "./_components/security/Security";
import Lead from "./_components/lead/Lead";
import CustomModal from "../CustomModal/CustomModal";
import { useRouter } from "next/navigation";

const NAV = [
  { k: "general", label: "General", sub: "Name, ID, delete", ink: "#1f3fae", tint: "#e8edfb", icon: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" },
  { k: "model", label: "Model & instructions", sub: "How it thinks and talks", ink: "#5b45d6", tint: "#f3eefc", icon: "M9 3v2M15 3v2M9 19v2M15 19v2M3 9h2M3 15h2M19 9h2M19 15h2M7 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM9 9h6v6H9z" },
  { k: "chatInterface", label: "Chat interface", sub: "Colours, greeting, bubble", ink: "#f26b38", tint: "#ffeadd", icon: "M21 12a8 8 0 0 1-12 7l-5 1 1-4a8 8 0 1 1 16-4z" },
  { k: "security", label: "Security", sub: "Visibility and limits", ink: "#0f8a5f", tint: "#e6f7f1", icon: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" },
  { k: "lead", label: "Lead form", sub: "What to ask customers", ink: "#1d8bc0", tint: "#e5f4fb", icon: "M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1zM8 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M8 11h8M8 15h5" },
];

function Settings({
  chatbotId,
  chatbotName,
  assistantType,
  botType,
  isPlanNotification,
  setIsPlanNotification,
}: any) {
  const router = useRouter();
  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// check which setting tab is active
  const chabotSettings = botDetails?.chabotSettings;
  return (
    <div className="settings-container st-v2">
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
      <div className="st-shell">
        <nav className="st-nav" aria-label="Settings sections">
          <div className="st-nav__title">Settings</div>
          {NAV.map((n) => {
            const on = chabotSettings === n.k;
            return (
              <button
                key={n.k}
                className={`st-nav__item${on ? " is-on" : ""}`}
                style={{ ["--ink" as any]: n.ink, ["--tint" as any]: n.tint }}
                aria-current={on ? "page" : undefined}
                onClick={() => botContext?.handleChange("chabotSettings")(n.k)}
              >
                <span className="st-nav__tile">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={n.icon} />
                  </svg>
                </span>
                <span className="st-nav__text">
                  <span className="st-nav__label">{n.label}</span>
                  <span className="st-nav__sub">{n.sub}</span>
                </span>
              </button>
            );
          })}
          <div className="st-nav__foot">Each section saves on its own. Remember to press Save before switching.</div>
        </nav>
        <div className="st-body">
          {chabotSettings === "general" && (
            <General chatbotId={chatbotId} chatbotName={chatbotName} assistantType={assistantType} />
          )}
          {chabotSettings === "model" && <Model chatbotId={chatbotId} botType={botType} />}
          {chabotSettings === "chatInterface" && <ChatInterface chatbotId={chatbotId} />}
          {chabotSettings === "security" && <Security chatbotId={chatbotId} />}
          {chabotSettings === "lead" && <Lead chatbotId={chatbotId} />}
        </div>
      </div>
    </div>
  );
}

export default Settings;
