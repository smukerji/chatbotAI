import React, { useEffect, useState } from "react";
import Image from "next/image";
import TrLoader from "@/app/_components/TrLoader";
import MoreDotsIcon from "./MoreDotsIcon";
import shareIcon from "../../../../../public/sections-images/common/share.svg";
import duplicateIcon from "../../../../../public/sections-images/common/document-copy.svg";
import renameIcon from "../../../../../public/sections-images/common/edit.svg";
import deleteIcon from "../../../../../public/sections-images/common/trash.svg";

/// gradient avatar backgrounds, cycled by index - purely decorative, not data
const AVATAR_GRADIENTS = [
  "linear-gradient(135deg, #2E58EA, #5C8DFF)",
  "linear-gradient(135deg, #EC4899, #F472B6)",
  "linear-gradient(135deg, #10B981, #34D399)",
  "linear-gradient(135deg, #F59E0B, #FCD34D)",
  "linear-gradient(135deg, #7C5CFF, #A78BFA)",
];

const GOAL_LABELS: Record<string, string> = {
  cs: "Customer support",
  sales: "Sales",
  it: "IT helpdesk",
  booking: "Bookings",
  ecommerce: "Online store",
  re: "Real estate",
};
const INDUSTRY_LABELS: Record<string, string> = {
  "sme-business": "Small business",
  "hospitality-expert": "Hospitality",
  "real-estate": "Real estate",
  general: "General",
  shopify: "Shopify",
};

/// turn the stored assistantType (e.g. "cs-agent-real-estate") into readable text
export function describeAssistantType(assistantType?: string, botType?: string) {
  if (!assistantType) return botType === "bot-v2" || !botType ? "Chatbot" : botType;
  const match = String(assistantType).match(/^([a-z]+)-agent-(.+)$/);
  if (match) {
    const goal = GOAL_LABELS[match[1]];
    const industry = INDUSTRY_LABELS[match[2]] || match[2].split("-").join(" ");
    if (goal && goal !== industry) return `${goal} · ${industry}`;
    if (goal) return goal;
  }
  return String(assistantType).split("-").join(" ");
}

/// derive up to two initials from the real chatbot name
function getInitials(name: string) {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function GridLayout({
  chatbotData,
  changeMenu,
  openMenu,
  openChatbot,
  setOpenShareModal,
  setChatbotId,
  chatbotId,
  setOpenDeleteModal,
  setOpenRenameModal,
  disabled,
  openingChatbotId,
  onCreate,
  createDisabled,
  slotsLeft,
  planExpired,
}: any) {
  /// state to maintain the hovering over chatbots
  const [currentChatbotId, setCurrentChatbotId] = useState(null);

  useEffect(() => {
    // Handle chatbot click event
    const handleChatbotClick = (event: any) => {
      // Check if the event target is the chatbot or any of its children
      if (event.target.closest(".chatbot")) {
        /// Open the chatbot menu
        changeMenu(null);
      }
    };

    // Handle menu-icon click event
    const handleChatbotMenuClick = (event: any) => {
      // Check if the event target is the chatbot or any of its children
      const menuClick = event.target.closest(".chatbot-actions");

      if (menuClick?.value == 0) {
        /// if share is clicked
        /// Open the chatbot menu
        setOpenShareModal(true);
      } else if (menuClick?.value == 1) {
        /// if dulpicate is clicked
      } else if (menuClick?.value == 2) {
        /// if rename is clicked
        setOpenRenameModal(true);
      } else if (menuClick?.value == 3) {
        /// if delete is clicked
        setOpenDeleteModal(true);
      }
    };

    // Attach the event listeners to the document body
    document.body.addEventListener("click", handleChatbotClick);
    document.body.addEventListener("click", handleChatbotMenuClick);

    // document.body.addEventListener("click", handleMenuIconClick);

    // Clean up the event listeners when the component is unmounted
    return () => {
      document.body.removeEventListener("click", handleChatbotClick);
      document.body.removeEventListener("click", handleChatbotMenuClick);

      //   document.body.removeEventListener("click", handleMenuIconClick);
    };
  }, []);

  if (chatbotData?.length > 0) {
    return (
      <div
        className="chatbot-grid"
        style={{ pointerEvents: disabled ? "none" : "all" }}
      >
        {chatbotData?.map((data: any, index: number) => {
          return (
            <React.Fragment key={index}>
              <div
                className={`chatbot${
                  openingChatbotId === data.id ? " chatbot-opening" : ""
                }`}
                key={data.id}
                role="button"
                tabIndex={0}
                aria-busy={openingChatbotId === data.id}
                aria-label={`Open ${data.name}`}
                onMouseEnter={() => setCurrentChatbotId(data.id)}
                onMouseLeave={() => {
                  setCurrentChatbotId(null);
                }}
                onClick={(event: any) => {
                  // clicks inside the actions menu must not open the dashboard
                  if (event.target.closest(".menu")) return;
                  openChatbot(data.id);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openChatbot(data.id);
                  }
                }}
                style={{
                  background: `${
                    data.id === currentChatbotId || openMenu?.[index]
                      ? "rgba(46, 88, 234, 0.12)"
                      : ""
                  }`,
                }}
                //   onClick={() => openMenu && setOpenMenu(null)}
              >
                <div className="chatbot-card-top">
                  <div
                    className="avatar"
                    style={{
                      background: AVATAR_GRADIENTS[index % AVATAR_GRADIENTS.length],
                      color: index % AVATAR_GRADIENTS.length === 3 ? "#1B1405" : "#fff",
                    }}
                  >
                    {getInitials(data.name)}
                  </div>
                  <div className="chatbot-card-title">
                    <div className="name">{data.name}</div>
                    <div className="subtitle">
                      {describeAssistantType(data?.assistantType, data?.botType)}
                    </div>
                  </div>
                </div>
                {openingChatbotId === data.id ? (
                  <div className="chatbot-opening-overlay">
                    <TrLoader size="small" label="Opening dashboard…" />
                  </div>
                ) : null}
                <div className="trained-line">
                  {Number(data?.numberOfCharacterTrained) > 0
                    ? `${Number(data.numberOfCharacterTrained).toLocaleString()} characters learned`
                    : "No pages or files learned yet"}
                </div>
                <div className="mini-stats">
                  <span>
                    <b>{Number(data?.noOfMessagesSent || 0).toLocaleString()}</b>{" "}
                    messages
                  </span>
                  <span
                    className={`status-pill ${
                      data?.lastTrained ? "status-trained" : "status-draft"
                    }`}
                  >
                    <span className="status-dot" aria-hidden="true" />
                    {data?.lastTrained ? "Live · trained" : "Draft"}
                  </span>
                </div>

                {/* opening the menu for chatbot actions */}
                <button
                  type="button"
                  className="menu-icon"
                  aria-label={`Actions for ${data.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    changeMenu({ [index]: !openMenu?.[index] });
                    setChatbotId(data.id);
                  }}
                >
                  <MoreDotsIcon />
                </button>

                {/* opening the menu for chatbot actions */}
                {openMenu?.[index] ? (
                  <div className={`menu ${openMenu?.[index] && "active"}`}>
                    <ul>
                      <li className="chatbot-actions" value={0}>
                        <Image src={shareIcon} alt={"share-icon"} /> Share
                      </li>
                      {/* <li className="chatbot-actions" value={1}>
                        <Image src={duplicateIcon} alt={'duplicate-icon'} />
                        Duplicate
                      </li> */}

                      <li className="chatbot-actions" value={2}>
                        <Image src={renameIcon} alt={"rename-icon"} /> Rename
                      </li>
                      <li className="chatbot-actions" value={3}>
                        <Image src={deleteIcon} alt={"delete-icon"} />
                        Delete
                      </li>
                    </ul>
                  </div>
                ) : null}
              </div>
            </React.Fragment>
          );
        })}
        {onCreate ? (
          <button
            type="button"
            className="new-assistant-tile"
            onClick={onCreate}
            disabled={createDisabled}
          >
            <span className="new-assistant-icon" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.4">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </span>
            <span className="new-assistant-text">
              <span className="new-assistant-title">New assistant</span>
              <span className="new-assistant-sub">
                {planExpired
                  ? "Your plan has expired — renew to create more"
                  : `3 quick questions · ready in about a minute${
                      slotsLeft !== undefined
                        ? slotsLeft === 0
                          ? " · plan limit reached"
                          : ` · ${slotsLeft} slot${slotsLeft === 1 ? "" : "s"} left`
                        : ""
                    }`}
              </span>
            </span>
          </button>
        ) : null}
      </div>
    );
  }
}

export default GridLayout;
