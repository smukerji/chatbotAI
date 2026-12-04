"use client";
import {
  LoadingOutlined,
  MessageOutlined,
  MoreOutlined,
} from "@ant-design/icons";
import {
  fromUnixTime,
  format
} from "date-fns";

import { Modal, Spin, message, Button } from "antd";
import React, { Suspense, useContext, useEffect, useState } from "react";
import { useCookies } from "react-cookie";
import "./chatbot.scss";
// import gridIcon from "../../../../public/svgs/grid-icon.svg";
import GridLayout from "./_components/GridLayout";
import TableLayout from "./_components/TableLayout";
import DeleteModal from "./dashboard/_components/Modal/DeleteModal";
import ShareModal from "./dashboard/_components/Modal/ShareModal";
import { redirect, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import dynamic from "next/dynamic";
import Link from "next/link";
import RenameModal from "./dashboard/_components/Modal/RenameModal";
import Icon from "../../_components/Icon/Icon";
import GridIcon from "../../../assets/svg/GridIcon";
import MenuIcon from "../../../assets/svg/MenuIcon";
import NewChatbotNameModal from "./dashboard/_components/Modal/NewChatbotNameModal";
import LimitReachedModal from "./dashboard/_components/Modal/LimitReachedModal";
import { CreateBotContext } from "../../_helpers/client/Context/CreateBotContext";
import { UserDetailsContext } from "../../_helpers/client/Context/UserDetailsContext";
import { JWT_EXPIRED } from "../../_helpers/errorConstants";
import axios from "axios";

import { CreateVoiceBotContext } from "../../_helpers/client/Context/VoiceBotContextApi";
import VoicebotTableLayout from "./_components/VoicebotTableLayout";
import TrLoader from "../../_components/TrLoader";
// import GridIcon from "../../as";

const antIcon = (
  <LoadingOutlined style={{ fontSize: 24, color: "#5C8DFF" }} spin />
);

function Chatbot() {
  const initialState = {
    firstMessage: "",
    transcriber: {
      provider: "deepgram",
      model: "nova-2",
      language: "en-IN",
      // smartFormat: false,
      languageDetectionEnabled: false,
      // keywords: [""],
      endpointing: 255,
    },
    model: {
      messages: [{ content: "default", role: "system" }],

      toolIds: [""], //we deleted this field in the backend
      provider: "openai",
      model: "gpt-4o",
      temperature: 0,

      maxTokens: 300,
      emotionRecognitionEnabled: false,
      numFastTurns: 1,
    },
    voice: {
      fillerInjectionEnabled: false,
      provider: "azure",
      voiceId: "andrew",
      // speed: 1.25,
      chunkPlan: {
        enabled: true,
        minCharacters: 10,
        punctuationBoundaries: [
          { value: "0", label: "。" },
          { value: "1", label: "，" },
        ], //need to update this beffore sending it to vapi server
        formatPlan: {
          enabled: true,
          numberToDigitsCutoff: 2025,
          // replacements: [{ type: "exact", key: "", value: "" }],
        },
      },
    },
    firstMessageMode: "assistant-speaks-first",
    llmRequestDelaySeconds: 0.1,
    responseDelaySeconds: 0.1,
    hipaaEnabled: false,
    // clientMessages: [],//need to update this before sending to the vapi server
    // serverMessages: [],//need to update this before sending to the vapi server
    silenceTimeoutSeconds: 30,
    maxDurationSeconds: 600,
    backgroundSound: "office",
    backchannelingEnabled: false,
    backgroundDenoisingEnabled: false,
    modelOutputInMessagesEnabled: false,
    transportConfigurations: [
      {
        provider: "twilio",
        timeout: 60,
        record: false,
        recordingChannels: "mono",
      },
    ],
    name: "",
    numWordsToInterruptAssistant: 0,

    voicemailDetection: {
      provider: "twilio",
      voicemailDetectionTypes: ["machine_end_beep", "machine_end_silence"],
      enabled: true,
      machineDetectionTimeout: 31,
      machineDetectionSpeechThreshold: 3500,
      machineDetectionSpeechEndThreshold: 2750,
      machineDetectionSilenceTimeout: 6000,
    },
    voicemailMessage: "",
    endCallMessage: "",
    // endCallPhrases: [""],
    metadata: {},
    // serverUrl: "",
    // serverUrlSecret: "",
    analysisPlan: {
      summaryPrompt: "",
      summaryRequestTimeoutSeconds: 10.5,
      structuredDataRequestTimeoutSeconds: 10.5,
      successEvaluationPrompt: "",
      successEvaluationRubric: "NumericScale",
      successEvaluationRequestTimeoutSeconds: 10.5,
      structuredDataPrompt: "",
      structuredDataSchema: {
        type: "object",
        properties: [
          "",
        ] /**this type is {} not [], [] is given for ui manage only. This need to refactor before the time value send to the vapi server */,
      },

      artifactPlan: {
        recordingEnabled: true,
        videoRecordingEnabled: false,
        recordingS3PathPrefix: "",
      }, //deleted
      messagePlan: {
        idleMessages:
          [] /**this need to be update before sending to the vapi server. */,
        idleMessageMaxSpokenCount: 5.5,
        idleTimeoutSeconds: 17.5,
      }, //delete
      startSpeakingPlan: {
        waitSeconds: 0.4,
        smartEndpointingEnabled: false,
        transcriptionEndpointingPlan: {
          onPunctuationSeconds: 0.1,
          onNoPunctuationSeconds: 1.5,
          onNumberSeconds: 0.5,
        },
      }, //deleted
      stopSpeakingPlan: { numWords: 0, voiceSeconds: 0.2, backoffSeconds: 1 }, //deleted
      monitorPlan: { listenEnabled: false, controlEnabled: false }, //deleted
      credentialIds: [""], //deleted
    },
  };

  const { status } = useSession();
  const router = useRouter();
  const params: any = useSearchParams();

  const interactionFrom = params.get("interactionFrom") === "true";

  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  /// state to store user plan
  // const [userDetails, setUserDetails]: any = useState({});

  //manage limit model
  const [openLimitModal, setOpenLimitModel] = useState(false);

  /// chatbots details state
  const [chatbotData, setChatbotData] = useState([]);
  const [cookies, setCookie] = useCookies(["userId"]);

  /// loading state
  const [loading, setLoading] = useState(true);
  const [voiceBotLoading, setVoiceBotLoading] = useState(true);

  /// state for showing the chabot list
  const [listType, setListType]: any = useState("grid");

  // state for showing the voicebot list
  const [voiceListType, setVoiceListType]: any = useState("grid");

  /// search term used to filter the assistant list (real client-side filter, no fake data)
  const [search, setSearch] = useState("");

  const [chatbotId, setChatbotId] = useState("");

  /// managing share chatbot
  const [openShareModal, setOpenShareModal] = useState(false);

  /**
   *
   * description Voicebot properties
   *
   *
   */

  const voiceBotContextData: any = useContext(CreateVoiceBotContext);
  const voicebotDetails = voiceBotContextData.state;

  /**
   * states goes here
   */
  const [isVoiceBotActived, setIsVoiceBotActived] = useState(false);

  const [voiceAssistantList, setVoiceAssistantList] = useState([]);

  /**
   * Handler goes heres
   */

  const voiceBotActiveDeactiveHandler = (activeValue: boolean) => {
    setIsVoiceBotActived(activeValue);
  };

  const getAllVoiceAssistantData = async () => {
    setVoiceBotLoading(true);
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}voicebot/dashboard/api/assistant?userId=${cookies.userId}`,
        {
          method: "GET",
        }
      );
      const data = await res.json();

      
      setVoiceAssistantList(data?.assistants);
    } catch (error: any) {
      console.log("Error in fetching voice assistant data", error);
      message.error("Error in fetching voice assistant data");
    } finally {
      setVoiceBotLoading(false);
    }
  };

  const getDate =(ts:number) => {
    if (!ts) return "";

    const date = fromUnixTime(ts);

    return format(date, "PP");
  }

  const selectedAssistantHandler = (assistantInfo: any) => {
    voiceBotContextData.setAssistantInfo(assistantInfo);

    voiceBotContextData.setState(JSON.parse(JSON.stringify(initialState)));
    // voiceBotContextData.setAssistantMongoId(assistantInfo._id);
    // if(assistantInfo?.vapiId){
    //   voiceBotContextData.setAssistantVapiId(assistantInfo.vapiId);
    // }
    voiceBotContextData.setCurrentAssistantPage(0);
    router.push("/voicebot/dashboard?interaction=voicebot");
  };

  /**
   * UseEffect goes here
   */

  useEffect(() => {
    const fetchData = async () => {
      await getAllVoiceAssistantData();
    };

    fetchData();
  }, []);

  /**
   *
   * voice bot property ended
   *
   */

  /// state for opening menu for the chabot list
  const [openMenu, setOpenMenu]: any = useState(null);
  const changeMenu = (value: any) => {
    setOpenMenu(value);
  };

  const [changeFlag, setChangeFlag] = useState(false);

  /// managing delete chatbot
  const [openDeleteModal, setOpenDeleteModal] = useState(false);

  /// managing renaming chatbot
  const [openRenameModal, setOpenRenameModal] = useState(false);

  /// managing new chatbot name modal
  const [openNewChatbotNameModal, setOpenNewChatbotNameModal] = useState(false);
  const [user, setUser] = useState<any>(null);
  const [isPlanNotification, setIsPlanNotification] = useState(false);

  // const showModal = async () => {
  //   const checkPlan = await axios.put(
  //     `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing/stripe-payment-gateway`,
  //     { u_id: cookies.userId }
  //   );
  //   if (checkPlan.data.msg == 0) {
  //     // setIsModalOpen(true);
  //     window.location.href = 'http://localhost:3000/chatbot'
  //   }
  //   // setIsModalOpen(true);
  // };

  const getUser = async () => {
    const response = await axios.get(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/user?userId=${cookies.userId}`
    );

    /// if user does not have any plan then redirect to create-first-bot page
    if (!response.data.user.planId && response.data.user.voiceBotCount <= 0) {

      router.push("/create-first-assistant");
    }
    setUser(response.data.user);
  };

  const handleCancel = () => {
    // router.push("home/pricing");
    // setIsModalOpen(false);
  };

  /// retrive the chatbots details
  useEffect(() => {
    if(interactionFrom){
      setIsVoiceBotActived(true);
    }
    getUser();
    const fetchData = async () => {
      try {
        setLoading(true);
        /// get chatbot details
        const response = await fetch(
          `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api`,
          {
            method: "POST",
            body: JSON.stringify({ userId: cookies.userId }),
            next: { revalidate: 0 },
          }
        );
        const data = await response.json();

        /// check if session is expired
        if (data.message == JWT_EXPIRED) {
          window.location.href = "/account/login";
        }

        /// get the user and plan details
        const userDetailsresponse = await fetch(
          `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/account/user/details?userId=${cookies?.userId}`,
          {
            method: "GET",
            next: { revalidate: 0 },
          }
        );
        const userDetails = await userDetailsresponse.json();
        userDetailContext?.handleChange("noOfChatbotsUserCreated")(
          userDetails?.noOfChatbotsUserCreated
        );

        // botContext?.handleChange("plan")(userDetails?.plan);

        // setUserDetails(userDetails);
        setChatbotData(data.chatbots);
        setLoading(false);
      } catch (error) {
        setLoading(false);
        console.error("Error fetching chatbot data:", error);
      }
    };

    fetchData();
  }, [changeFlag]);

  useEffect(() => {
    const planEndTimer = setInterval(() => {
      if (user) {
        const planEndDate = new Date(user?.endDate);

        if (new Date() > planEndDate) {
          setIsPlanNotification(true);
        }
      }
    }, 1000);

    return () => clearInterval(planEndTimer);
  }, [user]);

  const handleUpgradePlan = () => {
    setIsPlanNotification(false);
    router.push("/home/pricing");
  };

  const createVoiceBotHandler = () => {
    // voiceBotContextData.reInitiateState();
    window.location.href =
                    "/create-first-assistant?source=voicebot";
  };

  /// id of the chatbot whose dashboard is opening (pending feedback on click)
  const [openingChatbotId, setOpeningChatbotId] = useState<any>(null);

  /// view chatbot
  function openChatbot(id: any) {
    if (openingChatbotId) return;
    setOpeningChatbotId(id);
    /// send the user to dashboard page
    router.push(
      `${
        process.env.NEXT_PUBLIC_WEBSITE_URL
      }chatbot/dashboard?${encodeURIComponent("chatbot")}=${encodeURIComponent(
        JSON.stringify(
          chatbotData.filter((data: any) => {
            return data.id == id;
          })[0]
        )
      )}&editChatbotSource=${isPlanNotification ? "history" : "chatbot"}`
    );
  }

  /// -------------------- derived, real data only --------------------
  /// search is client-side only and filters whichever list is currently active
  const normalizedSearch = search.trim().toLowerCase();

  const filteredChatbotData = !normalizedSearch
    ? chatbotData
    : chatbotData.filter((bot: any) =>
        bot?.name?.toLowerCase().includes(normalizedSearch)
      );

  const filteredVoiceAssistantList = !normalizedSearch
    ? voiceAssistantList
    : voiceAssistantList.filter((assistant: any) =>
        assistant?.assistantName?.toLowerCase().includes(normalizedSearch)
      );

  /// total messages sent across all of the user's chatbots (sum of a real per-bot field)
  const totalMessagesSent = chatbotData.reduce(
    (total: number, bot: any) => total + (bot?.noOfMessagesSent || 0),
    0
  );

  const messageLimit = userDetails?.plan?.messageLimit;
  /// messages counted against the current plan (backend counter shown in the header)
  const planMessagesUsed: number | undefined =
    typeof userDetails?.totalMessageCount === "number"
      ? userDetails.totalMessageCount
      : undefined;
  const planName = userDetails?.plan?.name;
  const statsLoading = isVoiceBotActived ? voiceBotLoading : loading;

  /// greeting uses the real first name from the header's user details
  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const rawFirstName = String(userDetails?.firstName || "").trim();
  const firstName = rawFirstName
    ? rawFirstName.charAt(0).toUpperCase() + rawFirstName.slice(1)
    : "";

  /// "live" = chatbots that have finished training at least once
  const liveCount = chatbotData.filter((bot: any) => !!bot?.lastTrained).length;

  /// plan limits (stored as strings on some plans)
  const chatbotLimit = Number(userDetails?.plan?.numberOfChatbot) || 0;
  const chatbotsCreated = Number(userDetails?.noOfChatbotsUserCreated);
  const usedSlots = Number.isFinite(chatbotsCreated) && chatbotsCreated > 0
    ? chatbotsCreated
    : chatbotData.length;
  const slotsLeft = chatbotLimit ? Math.max(chatbotLimit - usedSlots, 0) : undefined;

  const numericMessageLimit = Number(messageLimit) || 0;
  const messagePercent =
    planMessagesUsed !== undefined && numericMessageLimit
      ? Math.min((planMessagesUsed / numericMessageLimit) * 100, 100)
      : undefined;
  const messagePercentLabel =
    messagePercent === undefined
      ? ""
      : messagePercent > 0 && messagePercent < 1
      ? "<1%"
      : `${Math.round(messagePercent)}%`;

  const planEndDate = user?.endDate ? new Date(user.endDate) : null;
  const planEndValid = planEndDate && !isNaN(planEndDate.getTime());
  const planExpired = !!(planEndValid && planEndDate! < new Date());

  const formatNumber = (value: any) => Number(value || 0).toLocaleString();

  /// create a new chatbot (same rules as before: expired plan → pricing, limit → modal)
  const createChatbotHandler = () => {
    if (user && new Date(user?.endDate) < new Date()) {
      message.warning(
        "Your plan has expired. Renew or upgrade to create a new chatbot."
      );
      router.push("/home/pricing");
      return;
    }
    if (
      userDetails?.noOfChatbotsUserCreated + 1 >
      userDetails?.plan?.numberOfChatbot
    ) {
      setOpenLimitModel(true);
      return;
    }
    window.location.href = "/create-first-assistant?source=chatbot";
  };

  if (status === "authenticated" || cookies?.userId) {
    return (
      <div
        className="chatbot-list-container"
        onClick={() => openMenu && setOpenMenu(null)}
      >
        {/*------------------------------------------hero----------------------------------------------*/}
        <div className="cl-hero">
          <div className="cl-hero-text">
            {firstName ? (
              <span className="cl-greeting">
                {greeting}, {firstName}
              </span>
            ) : null}
            <h1 className="cl-headline">
              Your <span className="cl-gradient-text">assistants</span> are
              working
            </h1>
            {isVoiceBotActived ? null : loading ? (
              <span className="cl-live-badge cl-live-placeholder" aria-hidden="true" />
            ) : chatbotData.length > 0 ? (
              <span
                className={`cl-live-badge${liveCount ? "" : " cl-live-badge-idle"}`}
              >
                <span className="cl-pulse-dot" aria-hidden="true" />
                {liveCount
                  ? `${liveCount} live`
                  : "No trained assistants yet"}
                {liveCount && liveCount < chatbotData.length
                  ? ` · ${chatbotData.length - liveCount} still in draft`
                  : ""}
              </span>
            ) : null}
          </div>
          <div className="cl-search">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              className="assistant-search-input"
              type="text"
              aria-label={
                isVoiceBotActived ? "Search voicebots" : "Search assistants"
              }
              placeholder={
                isVoiceBotActived ? "Search voicebots" : "Search assistants"
              }
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onClick={(event) => event.stopPropagation()}
            />
          </div>
        </div>

        {/*------------------------------------------stat cards----------------------------------------------*/}
        <div className="stat-strip">
          <div className="stat-tile stat-tile-blue">
            <span className="stat-icon">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" aria-hidden="true">
                <rect x="3" y="8" width="18" height="12" rx="3" />
                <path d="M12 8V4M8 14h.01M16 14h.01" />
              </svg>
            </span>
            <div className="stat-body">
              <div className="stat-label">
                {isVoiceBotActived ? "Voicebots" : "Active assistants"}
              </div>
              <div className="stat-value">
                {statsLoading ? (
                  <span className="stat-skeleton" />
                ) : isVoiceBotActived ? (
                  voiceAssistantList?.length || 0
                ) : (
                  <>
                    {chatbotData.length}
                    {chatbotLimit ? (
                      <span className="stat-value-limit"> / {chatbotLimit}</span>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="stat-tile stat-tile-violet">
            {messagePercent !== undefined && !loading ? (
              <div
                className="stat-ring"
                role="img"
                aria-label={`${formatNumber(planMessagesUsed)} of ${formatNumber(numericMessageLimit)} messages used`}
                style={{
                  background: `conic-gradient(#A78BFA 0 ${Math.max(messagePercent, planMessagesUsed ? 1.5 : 0)}%, rgba(255,255,255,.1) 0 100%)`,
                }}
              >
                <span>{messagePercentLabel}</span>
              </div>
            ) : (
              <span className="stat-icon">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" aria-hidden="true">
                  <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
                </svg>
              </span>
            )}
            <div className="stat-body">
              <div className="stat-label">Messages used</div>
              <div className="stat-value">
                {loading ? (
                  <span className="stat-skeleton" />
                ) : planMessagesUsed !== undefined && numericMessageLimit ? (
                  /// plan usage — same counter the header shows, so the two always agree
                  <>
                    {formatNumber(planMessagesUsed)}
                    <span className="stat-value-limit">
                      {" "}/ {formatNumber(numericMessageLimit)}
                    </span>
                  </>
                ) : (
                  formatNumber(totalMessagesSent)
                )}
              </div>
              {!loading && planMessagesUsed !== undefined && numericMessageLimit ? (
                <div className="stat-caption">
                  {formatNumber(totalMessagesSent)} all-time across your chatbots
                </div>
              ) : null}
            </div>
          </div>

          <div className="stat-tile stat-tile-orange">
            <span className="stat-icon">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" aria-hidden="true">
                <path d="M12 2 15 9l7 .5-5.5 4.5L18 21l-6-4-6 4 1.5-7L2 9.5 9 9z" />
              </svg>
            </span>
            <div className="stat-body">
              <div className="stat-label">Plan</div>
              <div className="stat-value stat-value-plan">
                {loading ? (
                  <span className="stat-skeleton stat-skeleton-wide" />
                ) : userDetails?.plan?.name ? (
                  planName
                ) : (
                  "No active plan"
                )}
              </div>
              {!loading && planEndValid ? (
                <div className={`stat-caption${planExpired ? " stat-caption-warn" : ""}`}>
                  {planExpired ? "Expired" : "Renews"}{" "}
                  {format(planEndDate as Date, "d MMM yyyy")}
                </div>
              ) : null}
            </div>
            <Link href="/home/pricing" className="stat-link">
              {planExpired ? "Renew" : "Upgrade"}
            </Link>
          </div>
        </div>

        {/*------------------------------------------tabs + view toggle----------------------------------------------*/}
        <div className="title-container">
          <div className="cl-tabs" role="tablist" aria-label="Assistant type">
            <button
              type="button"
              role="tab"
              aria-selected={!isVoiceBotActived}
              className={!isVoiceBotActived ? "cl-tab active" : "cl-tab"}
              onClick={() => voiceBotActiveDeactiveHandler(false)}
            >
              Chatbots
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={isVoiceBotActived}
              className={isVoiceBotActived ? "cl-tab active" : "cl-tab"}
              onClick={() => voiceBotActiveDeactiveHandler(true)}
            >
              Voicebots
            </button>
          </div>

          <div className="action-container">
            <div className="chatbot-list-action">
              <Icon
                className={
                  isVoiceBotActived
                    ? voiceListType === "grid"
                      ? "active"
                      : ""
                    : listType === "grid"
                      ? "active"
                      : ""
                }
                Icon={GridIcon}
                click={() => {
                  if (isVoiceBotActived) {
                    setVoiceListType("grid");
                  } else {
                    setListType("grid");
                  }
                }}
              />

              <Icon
                className={
                  isVoiceBotActived
                    ? voiceListType === "table"
                      ? "active"
                      : ""
                    : listType === "table"
                      ? "active"
                      : ""
                }
                Icon={MenuIcon}
                click={() => {
                  if (isVoiceBotActived) {
                    setVoiceListType("table");
                  } else {
                    setListType("table");
                  }
                }}
              />
            </div>
            {isVoiceBotActived ? (
              /// empty voicebot list shows its own CTA in the empty state
              !voiceBotLoading && !voiceAssistantList?.length ? null : (
              <button className="cl-new-btn" onClick={createVoiceBotHandler}>
                + New voicebot
              </button>
              )
            ) : listType === "table" || chatbotData.length === 0 ? (
              /// grid view has its own glowing "New assistant" tile
              <button
                className="cl-new-btn"
                onClick={createChatbotHandler}
                disabled={loading}
                title={
                  planExpired ? "Plan expired — renew to create chatbots" : undefined
                }
              >
                + New assistant
              </button>
            ) : null}
          </div>

          {openLimitModal ? (
            <LimitReachedModal setOpenLimitModel={setOpenLimitModel} />
          ) : null}
        </div>

        {!isVoiceBotActived ? (
          <>
            {/*------------------------------------------chatbot-list-grid----------------------------------------------*/}
            {listType === "grid" && (
              <GridLayout
                chatbotData={filteredChatbotData}
                changeMenu={changeMenu}
                openMenu={openMenu}
                openChatbot={openChatbot}
                openingChatbotId={openingChatbotId}
                setOpenShareModal={setOpenShareModal}
                chatbotId={chatbotId}
                setChatbotId={setChatbotId}
                setOpenDeleteModal={setOpenDeleteModal}
                setOpenRenameModal={setOpenRenameModal}
                onCreate={createChatbotHandler}
                createDisabled={loading}
                slotsLeft={slotsLeft}
                planExpired={planExpired}
                // disabled={user && new Date(user?.endDate) < new Date()}
              />
            )}

            {/*------------------------------------------chatbot-list-table----------------------------------------------*/}
            {listType === "table" && (
              <TableLayout
                chatbotData={filteredChatbotData}
                changeMenu={changeMenu}
                openMenu={openMenu}
                openChatbot={openChatbot}
                openingChatbotId={openingChatbotId}
                setOpenShareModal={setOpenShareModal}
                chatbotId={chatbotId}
                setChatbotId={setChatbotId}
                setOpenDeleteModal={setOpenDeleteModal}
                setOpenRenameModal={setOpenRenameModal}
                // disabled={user && new Date(user?.endDate) < new Date()}
              />
            )}
            <DeleteModal
              open={openDeleteModal}
              setOpen={setOpenDeleteModal}
              chatbotId={chatbotId}
              setChangeFlag={setChangeFlag}
              changeFlag={changeFlag}
            />
            <ShareModal
              open={openShareModal}
              setOpen={setOpenShareModal}
              chatbotId={chatbotId}
            />
            <RenameModal
              open={openRenameModal}
              setOpen={setOpenRenameModal}
              chatbotId={chatbotId}
              setChangeFlag={setChangeFlag}
              changeFlag={changeFlag}
            />

            <NewChatbotNameModal
              open={openNewChatbotNameModal}
              setOpen={setOpenNewChatbotNameModal}
              chatbotId={chatbotId}
            />

            {/*------------------------------------------loading/no-chatbots----------------------------------------------*/}
            {!loading && chatbotData?.length == 0 && (
              <div className="no-chatbots-container cl-empty">
                <span className="cl-empty-icon" aria-hidden="true">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
                    <rect x="3" y="8" width="18" height="12" rx="3" />
                    <path d="M12 8V4M8 14h.01M16 14h.01" />
                  </svg>
                </span>
                <p className="cl-empty-title">No chatbots yet</p>
                <p className="cl-empty-sub">
                  Create your first assistant — 3 quick questions and it&apos;s ready.
                </p>
              </div>
            )}
            {!loading &&
              chatbotData?.length > 0 &&
              filteredChatbotData?.length === 0 && (
                <div className="no-chatbots-container">
                  <p>No assistants match &quot;{search}&quot;.</p>
                </div>
              )}
            {loading && <TrLoader label="Loading your assistants…" />}


          </>
        ) : (
          <>
            {voiceBotLoading ? (
              <TrLoader label="Loading your voicebots…" />
            ) : !voiceAssistantList?.length ? (
              <div className="no-chatbots-container cl-empty cl-empty-voice">
                <span className="cl-empty-icon" aria-hidden="true">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
                    <rect x="9" y="3" width="6" height="11" rx="3" />
                    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                  </svg>
                </span>
                <p className="cl-empty-title">No voicebots yet</p>
                <p className="cl-empty-sub">
                  Give your business a voice that answers calls for you.
                </p>
                <button type="button" className="cl-new-btn" onClick={createVoiceBotHandler}>
                  + New voicebot
                </button>
              </div>
            ) : (
              <>
              {voiceListType === "grid" && (
                <div className="voicebot-list-container">
                  {filteredVoiceAssistantList?.length === 0 && (
                    <div className="no-chatbots-container">
                      <p>No voicebots match &quot;{search}&quot;.</p>
                    </div>
                  )}
                  {filteredVoiceAssistantList?.map((assistant: any, index: number) => (
                    <div
                      key={index}
                      className="voicebot-list-card"
                      onClick={() => selectedAssistantHandler(assistant)}
                    >
                      <div className="voicebot-card-top">
                        <span className="voicebot-avatar" aria-hidden="true">
                          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
                            <rect x="9" y="3" width="6" height="11" rx="3" />
                            <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                          </svg>
                        </span>
                        <div className="assistant-title">
                          {assistant.assistantName}
                        </div>
                      </div>
                      <div className="info-content">
                        <div className="info">
                          <div className="info-label">Number of Calls</div>
                          <div className="value">{assistant?.metadata?.totalCallLogs || 0}</div>
                        </div>
                        <div className="info">
                          <div className="info-label">Last Used</div>
                          <div className="value">{getDate(assistant?.metadata?.lastUsed) || "N.A"}</div>
                        </div>
                        <div className="info">
                          <div className="info-label">Last Trained</div>
                          <div className="value">{getDate(assistant?.metadata?.lastTrained) || "N.A"}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {voiceListType === "table" && (
                <VoicebotTableLayout
                  voiceAssistantList={filteredVoiceAssistantList}
                  selectedAssistantHandler={selectedAssistantHandler}
                  getDate={getDate}
                />
              )}
            </>
            )}
          </>
        )}
      </div>
    );
  } else if (status === "unauthenticated") {
    redirect("/account/login");
  }
  return <TrLoader label="Loading your assistants…" fullHeight />;
}

export default dynamic((): any => Promise.resolve(Chatbot), {
  ssr: false,
  loading: () => <TrLoader label="Loading your assistants…" fullHeight />,
});
