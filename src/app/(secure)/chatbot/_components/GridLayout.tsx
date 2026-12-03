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
  "linear-gradient(135deg, #5C8DFF, #2E58EA)",
  "linear-gradient(135deg, #FFB454, #FF8A3D)",
  "linear-gradient(135deg, #34D399, #159672)",
  "linear-gradient(135deg, #9AA3C9, #5A6189)",
];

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
                <div
                  className={`status-bar ${
                    data?.lastTrained ? "status-trained" : "status-draft"
                  }`}
                />
                <div className="chatbot-card-top">
                  <div
                    className="avatar"
                    style={{
                      background: AVATAR_GRADIENTS[index % AVATAR_GRADIENTS.length],
                    }}
                  >
                    {getInitials(data.name)}
                  </div>
                  <span
                    className={`status-badge ${
                      data?.lastTrained ? "status-trained" : "status-draft"
                    }`}
                  >
                    ● {data?.lastTrained ? "trained" : "draft"}
                  </span>
                </div>
                {openingChatbotId === data.id ? (
                  <div className="chatbot-opening-overlay">
                    <TrLoader size="small" label="Opening dashboard…" />
                  </div>
                ) : null}
                <div className="name">{data.name}</div>
                <div className="subtitle">
                  {data?.assistantType
                    ? String(data.assistantType)
                        .split("-")
                        .join(" ")
                    : data?.botType || "Chatbot"}
                </div>
                <div className="mini-stats">
                  <span>{data?.noOfMessagesSent || 0} msgs</span>
                  <span>
                    {data?.numberOfCharacterTrained
                      ? `${data.numberOfCharacterTrained} chars trained`
                      : "Not trained yet"}
                  </span>
                </div>

                {/* opening the menu for chatbot actions */}
                <button
                  type="button"
                  style={{
                    visibility: `${
                      data.id === currentChatbotId
                        ? "visible"
                        : openMenu?.[index]
                        ? "visible"
                        : "hidden"
                    }`,
                  }}
                  className="menu-icon"
                  aria-label="Chatbot actions"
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
      </div>
    );
  }
}

export default GridLayout;
