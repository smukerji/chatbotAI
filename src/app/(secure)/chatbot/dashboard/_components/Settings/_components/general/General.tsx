import React, { useContext, useEffect, useState } from "react";
import "./../general/general.scss";
import Icon from "@/app/_components/Icon/Icon";
import DeleteIcon from "@/assets/svg/DeleteIcon";
import { useCookies } from "react-cookie";
import { message, Select, Switch } from "antd";
import DeleteModal from "../../../Modal/DeleteModal";
import { CreateBotContext } from "../../../../../../../_helpers/client/Context/CreateBotContext";
import { UserDetailsContext } from "../../../../../../../_helpers/client/Context/UserDetailsContext";
import { formatNumber } from "../../../../../../../_helpers/client/formatNumber";
import { ChatbotSettingContext } from "../../../../../../../_helpers/client/Context/ChatbotSettingContext";

// Common IANA timezones grouped for easy selection
const TIMEZONE_OPTIONS = [
  { label: "UTC", value: "UTC" },
  { label: "Asia/Kolkata (IST +5:30)", value: "Asia/Kolkata" },
  { label: "Asia/Seoul (KST +9:00)", value: "Asia/Seoul" },
  { label: "Asia/Shanghai (CST +8:00)", value: "Asia/Shanghai" },
  { label: "Asia/Tokyo (JST +9:00)", value: "Asia/Tokyo" },
  { label: "Asia/Dubai (GST +4:00)", value: "Asia/Dubai" },
  { label: "Asia/Singapore (SGT +8:00)", value: "Asia/Singapore" },
  { label: "Europe/London (GMT/BST)", value: "Europe/London" },
  { label: "Europe/Paris (CET +1:00)", value: "Europe/Paris" },
  { label: "Europe/Berlin (CET +1:00)", value: "Europe/Berlin" },
  { label: "America/New_York (EST -5:00)", value: "America/New_York" },
  { label: "America/Chicago (CST -6:00)", value: "America/Chicago" },
  { label: "America/Denver (MST -7:00)", value: "America/Denver" },
  { label: "America/Los_Angeles (PST -8:00)", value: "America/Los_Angeles" },
  { label: "America/Toronto (EST -5:00)", value: "America/Toronto" },
  { label: "America/Sao_Paulo (BRT -3:00)", value: "America/Sao_Paulo" },
  { label: "Australia/Sydney (AEDT +11:00)", value: "Australia/Sydney" },
  { label: "Australia/Melbourne (AEDT +11:00)", value: "Australia/Melbourne" },
  { label: "Pacific/Auckland (NZDT +13:00)", value: "Pacific/Auckland" },
];

function General({ chatbotId, chatbotName, assistantType }: any) {
  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  const chatbotSettingContext: any = useContext(ChatbotSettingContext);
  const chatbotSettings = chatbotSettingContext?.chatbotSettings;

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  const [cookies, setCookies]: any = useCookies(["userId"]);

  const [currentChatbotName, setCurrentChatbotName] = useState(chatbotName);
  const [bookingTimezone, setBookingTimezone] = useState<string>(
    chatbotSettings?.bookingTimezone ?? "UTC"
  );
  const [savingTimezone, setSavingTimezone] = useState(false);
  // settings load after mount; pick up the saved values once they arrive
  useEffect(() => {
    if (chatbotSettings?.bookingTimezone) setBookingTimezone(chatbotSettings.bookingTimezone);
    if (chatbotSettings?.bookingApprovalRequired !== undefined)
      setApprovalRequired(chatbotSettings.bookingApprovalRequired !== false);
  }, [chatbotSettings?.bookingTimezone, chatbotSettings?.bookingApprovalRequired]);
  // Default ON: an owner who never changed it keeps approvals.
  const [approvalRequired, setApprovalRequired] = useState<boolean>(
    chatbotSettings?.bookingApprovalRequired !== false
  );
  const [savingApproval, setSavingApproval] = useState(false);

  const saveApprovalRequired = async (next: boolean) => {
    const prev = approvalRequired;
    setApprovalRequired(next);
    setSavingApproval(true);
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`, {
        method: "PUT",
        body: JSON.stringify({ chatbotId, userId: cookies?.userId, bookingApprovalRequired: next }),
      });
      if (!res.ok) throw new Error(String(res.status));
      message.success(next ? "Bookings will wait for your approval." : "Bookings will now be made straight away.");
      chatbotSettingContext?.loadData({ ...chatbotSettings, bookingApprovalRequired: next });
    } catch {
      setApprovalRequired(prev);
      message.error("Couldn't save the approval setting");
    } finally {
      setSavingApproval(false);
    }
  };

  const isBookingAgent = assistantType === "booking-agent-general";

  const changeName = async () => {
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`,
        {
          method: "PUT",
          body: JSON.stringify({
            chatbotId: chatbotId,
            userId: cookies?.userId,
            chatbotRename: currentChatbotName,
          }),
          next: { revalidate: 0 },
        }
      );
      const data = await res.json();
      message.success(data?.message);
      botContext.handleChange("chatbotName")(currentChatbotName);
    } catch (error) {
      console.log("Error while renaming chatbot", error);
    }
  };

  const saveBookingTimezone = async () => {
    setSavingTimezone(true);
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/setting/api`,
        {
          method: "PUT",
          body: JSON.stringify({
            chatbotId,
            userId: cookies?.userId,
            bookingTimezone,
          }),
        }
      );
      const data = await res.json();
      message.success("Booking timezone saved!");
      chatbotSettingContext?.loadData({
        ...chatbotSettings,
        bookingTimezone,
      });
    } catch (error) {
      message.error("Failed to save timezone");
    } finally {
      setSavingTimezone(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(chatbotId);
      message.success("ID copied to clipboard");
    } catch (err: any) {
      message.error("Copy Failed!", err.message);
    }
  };

  const [openDeleteModal, setOpenDeleteModal] = useState(false);

  const used = Number(botDetails?.totalCharCount ?? 0);
  const limit = Number(userDetails?.plan?.trainingDataLimit ?? 0);
  const pct = limit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const TYPE_LABEL: Record<string, string> = {
    "ecommerce-agent-shopify": "Shopify store assistant",
    "sales-agent-hospitality-expert": "Sales · Hospitality",
    "sales-agent-real-estate": "Sales · Real estate",
    "sales-agent-sme-business": "Sales · Small business",
    "cs-agent-real-estate": "Customer support · Real estate",
    "cs-agent-sme-business": "Customer support · Small business",
    "cs-agent-hospitality-expert": "Customer support · Hospitality",
    "it-agent-sme-business": "IT help desk · Small business",
    "it-agent-real-estate": "IT help desk · Real estate",
    "it-agent-hospitality-expert": "IT help desk · Hospitality",
    "re-agent-real-estate": "Property assistant",
    "research-agent-web-expert": "Web research assistant",
    "booking-agent-general": "Booking assistant",
  };

  return (
    <div className="general-setting-parent st-page">
      <section className="st-card">
        <h2 className="st-h">General</h2>
        <p className="st-sub">The basics of this assistant.</p>
        <div className="st-row">
          <label className="st-field st-grow">
            <span className="st-label">Assistant name</span>
            <input
              className="st-input"
              value={currentChatbotName}
              maxLength={60}
              onChange={(e) => setCurrentChatbotName(e.target.value)}
            />
          </label>
          {assistantType ? (
            <div className="st-field">
              <span className="st-label">Assistant type</span>
              <span className="st-static">{TYPE_LABEL[assistantType] ?? assistantType}</span>
            </div>
          ) : null}
        </div>
        <div className="st-actions">
          <button
            className="st-btn"
            disabled={!currentChatbotName?.trim() || currentChatbotName == chatbotName}
            onClick={() => changeName()}
          >
            Save changes
          </button>
        </div>
      </section>

      <section className="st-card st-facts">
        <div className="st-fact">
          <div className="st-label">Assistant ID</div>
          <div className="st-id">
            <code title={chatbotId}>{chatbotId}</code>
            <button className="st-icon-btn" onClick={handleCopy} aria-label="Copy assistant ID">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <rect x="9" y="9" width="12" height="12" rx="3" />
                <path d="M5 15V6a3 3 0 0 1 3-3h9" />
              </svg>
            </button>
          </div>
        </div>
        <div className="st-fact">
          <div className="st-label">Characters used</div>
          <div className="st-fact__value">
            {formatNumber(used)} <span>/ {formatNumber(limit)}</span>
          </div>
          <div className="st-meter" aria-hidden="true">
            <div style={{ width: `${pct}%` }} />
          </div>
        </div>
      </section>

      {isBookingAgent && (
        <section className="st-card">
          <h2 className="st-h">Bookings</h2>
          <p className="st-sub">How the booking agent handles visits.</p>
          <div className="st-row">
            <label className="st-field st-grow">
              <span className="st-label">Booking timezone</span>
              <Select
                className="st-select"
                value={bookingTimezone}
                onChange={(val) => setBookingTimezone(val)}
                showSearch
                optionFilterProp="label"
                options={TIMEZONE_OPTIONS}
                placeholder="Select timezone"
              />
              <span className="st-help">Used for every booking. Customers are never asked.</span>
            </label>
          </div>
          <div className="st-actions">
            <button
              className="st-btn"
              disabled={bookingTimezone === (chatbotSettings?.bookingTimezone ?? "UTC") || savingTimezone}
              onClick={saveBookingTimezone}
            >
              {savingTimezone ? "Saving…" : "Save timezone"}
            </button>
          </div>
          <div className="st-toggle-row">
            <div>
              <div className="st-toggle-row__title">Ask me before confirming</div>
              <div className="st-help">New, moved and cancelled bookings wait for your OK in Bookings or Live Activity.</div>
            </div>
            <Switch
              checked={approvalRequired}
              loading={savingApproval}
              onChange={saveApprovalRequired}
              aria-label="Ask me before confirming bookings"
            />
          </div>
        </section>
      )}

      <section className="st-card st-danger">
        <span className="st-danger__icon" aria-hidden="true">
          <Icon Icon={DeleteIcon} />
        </span>
        <div className="st-danger__text">
          <div className="st-danger__title">Delete this assistant</div>
          <div className="st-help">Removes its chats, leads and files for good. This can&apos;t be undone.</div>
        </div>
        <button className="st-btn st-btn--danger" onClick={() => setOpenDeleteModal(true)}>
          Delete assistant
        </button>
      </section>

      <DeleteModal
        open={openDeleteModal}
        setOpen={setOpenDeleteModal}
        chatbotId={chatbotId}
        reload={true}
      />
    </div>
  );
}

export default General;
