import React, { useContext, useEffect, useState } from "react";
import { LoadingOutlined } from "@ant-design/icons";
import Image from "next/image";
import MoreDotsIcon from "./MoreDotsIcon";
import shareIcon from "../../../../../public/sections-images/common/share.svg";
import duplicateIcon from "../../../../../public/sections-images/common/document-copy.svg";
import renameIcon from "../../../../../public/sections-images/common/edit.svg";
import deleteIcon from "../../../../../public/sections-images/common/trash.svg";
import { formatTimestamp } from "../../../_helpers/client/formatTimestamp";
import { formatNumber } from "../../../_helpers/client/formatNumber";
import { UserDetailsContext } from "../../../_helpers/client/Context/UserDetailsContext";

/// gradient avatar backgrounds, cycled by index - purely decorative, not data
const AVATAR_GRADIENTS = [
  "linear-gradient(135deg, #2E58EA, #5C8DFF)",
  "linear-gradient(135deg, #EC4899, #F472B6)",
  "linear-gradient(135deg, #10B981, #34D399)",
  "linear-gradient(135deg, #F59E0B, #FCD34D)",
  "linear-gradient(135deg, #7C5CFF, #A78BFA)",
];

/// derive up to two initials from the real chatbot name
function getInitials(name: string) {
  if (!name) return "?";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function TableLayout({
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

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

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

  // check if chatbotData is available
  if (chatbotData?.length > 0) {
    return (
      <div
        className="chabot-table"
        style={{ pointerEvents: disabled ? "none" : "all" }}
      >
        <table>
          <tbody>
            {/*------------------------------------------table-header----------------------------------------------*/}
            <tr>
              <th>Chatbot Name</th>
              <th>Total Characters </th>
              <th>Message Sent</th>
              <th>Last Trained</th>
              <th colSpan={2}>Last Used</th>
            </tr>

            {/*------------------------------------------table-data----------------------------------------------*/}
            {chatbotData?.map((data: any, index: number) => {
              return (
                <tr
                  className={`chatbot${
                    openingChatbotId === data.id ? " chatbot-opening" : ""
                  }`}
                  key={data.id ?? data.chatbotId ?? index}
                  tabIndex={0}
                  aria-busy={openingChatbotId === data.id}
                  onClick={(event: any) => {
                    // the actions menu / its trigger live in the last cell
                    if (event.target.closest(".menu, .menu-icon")) return;
                    openChatbot(data.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") openChatbot(data.id);
                  }}
                  style={{
                    background: `${
                      data.id === chatbotId || openMenu?.[index]
                        ? "rgba(46, 88, 234, 0.12)"
                        : ""
                    }`,
                  }}
                  //   onClick={() => openMenu && setOpenMenu(null)}
                >
                  <td>
                    <div
                      className="avatar"
                      style={{
                        background: AVATAR_GRADIENTS[index % AVATAR_GRADIENTS.length],
                      }}
                    >
                      {openingChatbotId === data.id ? (
                        <LoadingOutlined spin aria-label="Opening dashboard" />
                      ) : (
                        getInitials(data.name)
                      )}
                    </div>
                    {data.name}
                    {openingChatbotId === data.id ? (
                      <span className="opening-hint">Opening…</span>
                    ) : null}
                  </td>

                  <td>
                    <span>
                      {data?.numberOfCharacterTrained
                        ? formatNumber(data?.numberOfCharacterTrained)
                        : 0}
                    </span>

                    <span style={{ color: "var(--tr-color-muted)" }}>
                      /{formatNumber(userDetails?.plan?.trainingDataLimit)}
                    </span>
                  </td>

                  <td>{data?.noOfMessagesSent ? data?.noOfMessagesSent : 0}</td>

                  <td>
                    {formatTimestamp(
                      data?.lastTrained
                        ? data?.lastTrained
                        : new Date().getTime(),
                      true
                    )}
                  </td>

                  <td>
                    {formatTimestamp(
                      data?.lastUsed ? data?.lastUsed : new Date().getTime(),
                      true
                    )}
                  </td>
                  <td
                    style={{
                      textAlign: "end",
                    }}
                  >
                    <button
                      type="button"
                      //   style={{
                      //     visibility: `${
                      //       data.id === currentChatbotId
                      //         ? "visible"
                      //         : openMenu?.[index]
                      //         ? "visible"
                      //         : "hidden"
                      //     }`,
                      //   }}
                      style={{
                        opacity: `${openMenu?.[index] && 1}`,
                      }}
                      className="menu-icon"
                      aria-label="Chatbot actions"
                      onClick={() => {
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
                            <Image src={renameIcon} alt={"rename-icon"} />{" "}
                            Rename
                          </li>
                          <li className="chatbot-actions" value={3}>
                            <Image src={deleteIcon} alt={"delete-icon"} />
                            Delete
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }
}

export default TableLayout;
