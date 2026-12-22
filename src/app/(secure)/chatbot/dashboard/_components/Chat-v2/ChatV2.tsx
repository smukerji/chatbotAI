import React, { useContext, useEffect, useRef, useState, useMemo } from "react";
import { SyncOutlined, CodeOutlined, EditOutlined, BgColorsOutlined } from "@ant-design/icons";
import { useCookies } from "react-cookie";
import "../Chat/chat.scss";
import Image from "next/image";
import { Button, Slider, message, Modal, Typography } from "antd";
import ChatbotNameModal from "../../../../../_components/Modal/ChatbotNameModal";
import { getDate } from "../../../../../_helpers/client/getTime";
import copyIcon from "../../../../../../../public/svgs/copy-icon.svg";
import likeIcon from "../../../../../../../public/svgs/like.svg";
import dislikeIcon from "../../../../../../../public/svgs/dislike.svg";
import sendChatIcon from "../../../../../../../public/svgs/send.svg";
import { v4 as uuid } from "uuid";
import { CreateBotContext } from "../../../../../_helpers/client/Context/CreateBotContext";
import { ChatbotSettingContext } from "../../../../../_helpers/client/Context/ChatbotSettingContext";
import { formatTimestamp } from "../../../../../_helpers/client/formatTimestamp";
import RefreshBtn from "../../../../../../assets/svg/RefreshBtn";
import ExportBtn from "../../../../../../assets/svg/ExportBtn";
import ChatBotIcon from "../../../../../../../public/create-chatbot-svgs/ChatBotIcon.svg";
import SourcesDots from "../../../../../../../public/sources-dots.png";
import { UserDetailsContext } from "../../../../../_helpers/client/Context/UserDetailsContext";
import ReactToPrint from "react-to-print";
import { PrintingChats } from "../Printing-Chats/Printing";
import PhoneInput from "react-phone-input-2";
import "react-phone-input-2/lib/style.css";
import dynamic from "next/dynamic";

// import HighlightedInfoPage from "../Highlighted-Info/highlighted-info";

const HighlightedInfoPage = dynamic(
  () => import("../Highlighted-Info/highlighted-info"),
  {
    ssr: false,
  }
);

import {
  AUTHORIZATION_FAILED,
  JWT_EXPIRED,
} from "../../../../../_helpers/errorConstants";
import { useRouter } from "next/navigation";
import CustomModal from "../CustomModal/CustomModal";
import { parsePhoneNumber } from "awesome-phonenumber";
import CloseEmbedBotIcon from "@/assets/svg/CloseEmbedBotIcon";
import { ResponseStream } from "@/app/_helpers/client/ResponseStream";
import AgentTrace from "../AgenticView/AgentTrace";
import ApprovalCard, { PendingApproval } from "../AgenticView/ApprovalCard";
import RememberedNote from "../AgenticView/RememberedNote";
import CloseIcon from "@/assets/svg/CloseIcon";
import CloseBtn from "../../../../../../../public/close-circle.png";
import BackIcon from "../../../../../../../public/source-reference/arrow-left.png";
import MicIcon from "@/assets/svg/MicIcon";
import {
  LiveTranscriptionEvent,
  LiveTranscriptionEvents,
  useDeepgram,
  LiveConnectionState,
} from "@/app/_helpers/client/Context/DeepgramContext";
import {
  MicrophoneEvents,
  MicrophoneState,
  useMicrophone,
} from "@/app/_helpers/client/Context/MicrophoneContext";
import Icon from "@/app/_components/Icon/Icon";
import WebSearchIcon from "@/assets/svg/WebSearchIcon";
import Sources from "../Sources/Sources";
import MessageContent from "@/app/_components/MessageContent/MessageContent";
import VoiceInputMarker, { isSpoken } from "@/app/_components/VoiceInputMarker/VoiceInputMarker";
import { AudioLines, Square } from "lucide-react";
import { useVoiceMode } from "@/voice/browser/useVoiceMode";
import { voiceModeSetting } from "@/voice/settings";
import type { InputMode } from "@/voice/input-mode";
import "./voice-mode.scss";

const VOICE_STATUS_LABEL: Record<string, string> = {
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
};

/**
 * A random id this browser keeps per assistant, so the assistant can link this
 * visitor's earlier website chats. It identifies a browser, not a person, and is
 * never treated as proof of who is writing. Returns undefined when storage is
 * blocked (private mode, strict cookie settings).
 */
function visitorIdFor(chatbotId?: string): string | undefined {
  if (!chatbotId || typeof window === "undefined") return undefined;
  const key = `torri_visitor_${chatbotId}`;
  try {
    const known = window.localStorage.getItem(key);
    if (known && /^[A-Za-z0-9-]{16,64}$/.test(known)) return known;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const fresh = Array.from(bytes, (b: number) => b.toString(16).padStart(2, "0")).join("");
    window.localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return undefined;
  }
}

/** Fetches the real pending-approval doc (with its real Mongo _id) for this
 * conversation once a message's agentMeta.pendingApprovalId comes back
 * truthy — that value itself is just a `${chatbotId}:${threadId}` marker
 * from callAgent(), not the doc id the decide route needs. */
function AgentApprovalSlot({
  chatbotId,
  userId,
  threadId,
  onResolved,
}: {
  chatbotId: string;
  userId: string;
  threadId: string;
  onResolved: (result?: { text: string; trace: any[]; pendingApprovalId?: string }) => void;
}) {
  const [approval, setApproval] = useState<any>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(
      `/api/agents/pending?chatbotId=${chatbotId}&userId=${userId}&threadId=${threadId}&status=pending`
    )
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled) {
          setApproval(data?.items?.[0] ?? null);
          setChecked(true);
        }
      })
      .catch(() => setChecked(true));
    return () => {
      cancelled = true;
    };
  }, [chatbotId, userId, threadId]);

  if (!checked || !approval) return null;
  return (
    <ApprovalCard
      approval={approval}
      onResolved={(_id, _outcome, result) => {
        setApproval(null);
        onResolved(result);
      }}
    />
  );
}

function ChatV2({
  chatbot,
  messages,
  setMessages,
  messagesTime,
  setMessagesTime,
  threadID,
  sessionStartDate,
  setThreadId,
  setSessionStartDate,
  isPopUp = false,
  userId,
  chatbotName,
  chatbotDisplayName,
  suggestedMessages,
  initialMessage,
  profilePictureUrl,
  leadFields,
  leadTitle,
  userLeadDetails,
  isPlanNotification,
  setIsPlanNotification,
  userMessageColor,
  messagePlaceholder,
  userLocation,
  functionCallHandler = () => Promise.resolve(""),

  /* microphone handling states for popup */
  setupMicrophonePopup,
  stopMicrophonePopup,
  startMicrophonePopup,
  microphoneStatePopup,
  microphonePopup,

  /* deepgram handling states for popup */
  connectToDeepgramPopup,
  connectionStatePopup,
  connectionPopup,
  disconnectFromDeepgramPopup,

  // When rendered as AgenticView's primary pane, the chat is meant to be the
  // whole focus — ChatV2's own metadata sidebar defaults to collapsed
  // instead of its normal always-open default. The existing manual toggle
  // still works the same way once collapsed.
  isAgenticView = false,

  // The bot's voice-mode block, as the embedded widget loads it (it has no
  // settings context). The dashboard preview reads the settings context instead.
  voiceMode: widgetVoiceMode,
}: any) {
  let tempRef: any = useRef<HTMLDivElement>();
  const router = useRouter();

  /// get the bot context
  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  /// get the bot settings context
  const botSettingContext: any = useContext(ChatbotSettingContext);
  const botSettings = botSettingContext?.chatbotSettings;

  leadFields = botSettingContext?.chatbotSettings?.leadFields
    ? botSettingContext?.chatbotSettings?.leadFields
    : leadFields;

  const [cookies, setCookies] = useCookies([
    "userId",
    `leadDetails-${chatbot.id}`,
  ]);

  /// storing the input value
  const [userQuery, setUserQuery] = useState("");

  /// chat base response
  const [response, setResponse] = useState("");

  /// state to store the chat history id
  const chatHistoryId = useRef("");

  /// loading state
  const [loading, setLoading] = useState(false);

  /// skip leading form
  const [skipLeadForm, setSkipLeadForm] = useState(false);

  /// mobile sub screen handler
  const [mobileScreen, setMobileScreen] = useState("playground");

  /// isLeadform submitted
  const [isLeadFormSubmitted, setIsLeadFormSubmitted] = useState(false);
  const [leadError, setLeadError] = useState("");

  const chatWindowRef: any = useRef(null);

  /// for apply css for embed bot on mobile screens
  const [innerWidth, setInnerWidth] = useState(false);
  // detect whether current device is mobile/tab (width < 767)
  const [isMobileDevice, setIsMobileDevice] = useState(false);

  /// chatbot messages feedback pop up state
  const [open, setOpen] = useState(false);
  const [feedbackText, setfeedbackText] = useState("");
  const [feedbackIndex, setFeedbackIndex] = useState(0);
  const [feedbackStatus, setfeedbackStatus] = useState("");

  /// lead form errors
  const [emailError, setEmailError] = useState("");
  const [numberError, setNumberError] = useState("");
  const [nameError, setNameError] = useState("");
  const [validNumberError, setValidNumberError] = useState("");

  /// state to hide / show chatbot details
  const [showChatbotDetails, setShowChatbotDetails] = useState(!isAgenticView);

  /// state to ensure if user has turned webSearch on or off
  const [webSearch, setWebSearch] = useState(false);

  /// sources modal state (removed - now using inline sources component)
  const [selectedSources, setSelectedSources] = useState<any[]>([]);

  /// tool call sources state
  const currentToolSources = useRef<any[]>([]);

  /// deepagents harness trace/approval metadata for the in-flight reply —
  /// mirrors currentToolSources' lifecycle (set on stream event, attached to
  /// the message on "completed"). Filled from the torri.agent_meta event every
  /// web turn now sends (all web chat runs on the agent harness).
  const currentAgentMeta = useRef<{
    trace: any[];
    pendingApprovalId: string | null;
    leadChangeId?: string | null;
    steps?: any[];
    ms?: number | null;
  } | null>(null);

  /// Responses API: tracks the last response ID for conversation chaining
  const previousResponseId = useRef<string | null>(null);

  /// chatbot lead section state
  const [leadDetails, setLeadDetails] = useState({
    name: "",
    email: "",
    number: "",
  });

  /// sources container title
  const [sourcesContainerTitle, setSourcesContainerTitle] = useState("sources");

  /// to check if iframe is loaded or not
  const [iframeLoaded, setiFrameLoaded] = useState(false);

  /// state for max phone number limit
  const [mobileNumber, setMobileNumber] = useState("");
  const [isNumberValid, setIsNumberValid] = useState(false);

  /// sources data and if the source will be visible or not
  const [sourceVisible, setSourceVisible] = useState(false);
  // mobile sheet open state to control slide-up animation
  const [sheetOpen, setSheetOpen] = useState(false);
  const relevanceLevels = useMemo(
    () => [
      { label: "All", color: "#f6f1ea" },
      { label: "Most relevant", color: "#E0EDFF" },
      { label: "Relevant", color: "#D3F8DE" },
      { label: "Good", color: "#FFF3B2" },
      { label: "Low", color: "#FFD0B2" },
      { label: "Very low", color: "#FDD" },
    ],
    []
  );

  // active relevance filter (single-select). 'All' means no filter applied.
  const [activeRelevance, setActiveRelevance] = useState<string>("All");

  // color helpers: contrast and darken
  const hexToRgb = (hex: string) => {
    const h = hex.replace("#", "");
    const bigint = parseInt(
      h.length === 3
        ? h
            .split("")
            .map((c) => c + c)
            .join("")
        : h,
      16
    );
    return {
      r: (bigint >> 16) & 255,
      g: (bigint >> 8) & 255,
      b: bigint & 255,
    };
  };

  const getContrastColor = (hex: string) => {
    try {
      const { r, g, b } = hexToRgb(hex);
      // relative luminance
      const [R, G, B] = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
      return L > 0.5 ? "#000" : "#fff";
    } catch {
      return "#000";
    }
  };

  const darkenHex = (hex: string, pct = 0.45) => {
    try {
      const { r, g, b } = hexToRgb(hex);
      const nr = Math.max(0, Math.round(r * (1 - pct)));
      const ng = Math.max(0, Math.round(g * (1 - pct)));
      const nb = Math.max(0, Math.round(b * (1 - pct)));
      const toHex = (v: number) => v.toString(16).padStart(2, "0");
      return `#${toHex(nr)}${toHex(ng)}${toHex(nb)}`;
    } catch {
      return hex;
    }
  };

  const getRelevanceLabelForScore = (score: number) => {
    if (score >= 0.85) return "Most relevant";
    if (score >= 0.8) return "Relevant";
    if (score >= 0.7) return "Good";
    if (score >= 0.6) return "Low";
    return "Very low";
  };

  const extractScoreFromSource = (src: any): number | null => {
    if (!src) return null;
    if (typeof src.score === "number") return src.score;
    if (typeof src.score === "string" && src.score !== "") {
      const n = parseFloat(src.score);
      if (!isNaN(n)) return n;
    }
    const label = String(src.source || src.title || "");
    const match = label.match(/\(score:\s*([0-9.]+)\)/i);
    if (match) return parseFloat(match[1]);
    return null;
  };

  const handleRelevanceClick = (label: string) => {
    setActiveRelevance((prev) => (prev === label ? "All" : label));
  };

  // compute counts per relevance label based on selectedSources
  const relevanceCounts = useMemo(() => {
    const map = new Map<string, number>();
    relevanceLevels.forEach((r) => map.set(r.label, 0));
    if (!selectedSources || !selectedSources.length) return map;
    for (const src of selectedSources) {
      const s = extractScoreFromSource(src);
      if (s == null) continue; // unscored items don't belong to any bucket
      const label = getRelevanceLabelForScore(s);
      map.set(label, (map.get(label) || 0) + 1);
    }
    // fill 'All' as total items (including unscored)
    map.set("All", selectedSources.length);
    return map;
  }, [selectedSources, relevanceLevels]);

  const relevanceBarRef: any = useRef(null);

  const RelevanceBar = () => (
    <div className="relevance-bar" ref={relevanceBarRef}>
      {relevanceLevels
        // only render relevance items that have a positive count
        .filter((item) => (relevanceCounts.get(item.label) || 0) > 0)
        .map((item) => {
          const isActive = activeRelevance === item.label;
          const textColor = getContrastColor(item.color);
          const borderColor = isActive
            ? darkenHex(item.color, 0.45)
            : "transparent";
          const count = relevanceCounts.get(item.label) || 0;
          const pillRef: any = React.createRef();
          return (
            <div
              ref={pillRef}
              key={item.label}
              className={`relevance-level ${isActive ? "active" : ""}`}
              onClick={() => {
                handleRelevanceClick(item.label);
                // scroll the clicked pill to the start of the container
                setTimeout(() => {
                  try {
                    pillRef.current?.scrollIntoView({
                      inline: "start",
                      behavior: "smooth",
                    });
                  } catch (e) {
                    // ignore
                  }
                }, 0);
              }}
              style={{
                background: item.color,
                color: textColor,
                borderColor,
              }}
            >
              <span style={{ paddingRight: 8 }}>{item.label}</span>
              <span className="relevance-count">{count}</span>
            </div>
          );
        })}
    </div>
  );

  // const deepgram: any = useDeepgram();
  //// deepgram & mic context
  const {
    connection,
    connectToDeepgram,
    connectionState,
    disconnectFromDeepgram,
  } = useDeepgram();

  // const Microphone= useMicrophone();
  const {
    setupMicrophone,
    microphone,
    startMicrophone,
    microphoneState,
    stopMicrophone,
  }: any = useMicrophone();

  /// Voice mode (spec #104): talk to the bot hands-free in this same thread.
  /// The dashboard preview always offers it, so the owner can try it; the
  /// embedded widget only when the owner turned it on (#110).
  const voiceSetting = voiceModeSetting(isPopUp ? widgetVoiceMode : botSettings?.voiceMode);
  const voiceModeOffered = !isPopUp || voiceSetting.enabled;
  /// voice lines (greetings, small talk) added since history was last saved
  const voiceLinesUnsaved = useRef(false);
  /// a reply's bubble is on screen and its text is still arriving
  const replyBubbleOpen = useRef(false);
  const voice = useVoiceMode({
    chatbotId: chatbot.id,
    threadId: threadID,
    /// a spoken request the voice handed to the bot, or a typed message in
    /// voice mode: the normal send path, so history, plan limits and lead
    /// capture work as for typed chat. The core sends one at a time.
    sendMessage: (text, inputMode) => {
      if (loading) return Promise.resolve(false); // a reply is still on its way
      return submitMessage(text, inputMode);
    },
    /// greetings, small talk and "let me check" lines the voice said itself:
    /// shown in the thread (on messagesTime too, so the next history save
    /// keeps them). While a reply's bubble is still filling, they go just
    /// before it: its text is added to the last message.
    addExchange: (question, answer) => {
      const time = getDate();
      const lines: any[] = [
        ...(question ? [{ role: "user", content: question, inputMode: "voice" }] : []),
        ...(answer ? [{ role: "assistant", content: answer }] : []),
      ];
      const beforeLast = replyBubbleOpen.current;
      const add = (prev: any[], added: any[]) =>
        beforeLast ? [...prev.slice(0, -1), ...added, ...prev.slice(-1)] : [...prev, ...added];
      setMessages((prev: any) => add(prev, lines));
      setMessagesTime((prev: any) => add(prev, lines.map((line) => ({ ...line, messageTime: time }))));
      voiceLinesUnsaved.current = true;
    },
    recentMessages: () =>
      messages
        .filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m?.content === "string")
        .slice(-12)
        .map((m: any) => ({ role: m.role, content: m.content })),
    notify: (text) => message.warning(text),
  });

  /// Voice lines added after the last chat reply would otherwise be saved only
  /// with the next one: save them when voice mode turns off.
  useEffect(() => {
    if (voice.status !== "idle" || !voiceLinesUnsaved.current || !threadID) return;
    setMessagesTime((prev: any) => {
      storeHistory(prev, { countMessage: false });
      return prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.status]);

  /// Closing or minimising the widget turns voice mode off. The host page
  /// hides the iframe without the page inside noticing, so embed-bot.js tells
  /// us; our own close button stops it directly.
  useEffect(() => {
    if (!isPopUp) return;
    const onParentMessage = (event: MessageEvent) => {
      if (event.source === window.parent && event.data === "torri-widget-hidden") voice.stop();
    };
    window.addEventListener("message", onParentMessage);
    return () => window.removeEventListener("message", onParentMessage);
  }, [isPopUp, voice.stop]);

  /// deep gram action states
  const [recordingDuration, setRecordingDuration] = useState("0:00");
  let timer = useRef<any>(null);
  const [language, setLanguage] = useState("en");

  /// handling the chatbot ok action
  const handleOk = async () => {
    if (feedbackText.length < 10) {
      message.error("Please provide add more feeback");
      return;
    }
    setOpen(false);

    const response = await fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard/feedback/api`,
      {
        headers: {
          cache: "no-store",
        },
        method: "POST",
        body: JSON.stringify({
          chatbotId: chatbot.id,
          messages: [...messages.slice(0, feedbackIndex + 1)],
          feedback: { text: feedbackText, status: feedbackStatus },
        }),
        next: { revalidate: 0 },
      }
    );

    /// if response is ok then clear the feeback text
    if (!response.ok) throw new Error(await response.json());
    else {
      setfeedbackText("");
    }

    const body = await response.json();
    message.info(body?.message);
  };

  const handleUpgradePlan = () => {
    // setIsPlanNotification(false);
    router.push("/home/pricing");
  };

  /// Messages feedback opener
  async function openChatbotModal(index: number, status: string) {
    /// set the like/dislike btn check and the index to store the message history
    setFeedbackIndex(index);
    setfeedbackStatus(status);
    /// open the chatbot naming dialog box when creating bot
    setOpen(true);
  }

  /// Handle sources display
  const handleShowSources = (sources: any[]) => {
    setSelectedSources(sources);
    setSourceVisible(true);
  };

  useEffect(() => {
    if (chatWindowRef.current) {
      // Scroll to the bottom of the chat window
      setTimeout(() => {
        chatWindowRef.current?.scrollTo(0, chatWindowRef.current.scrollHeight);
      }, 50);
    }
  }, [response, messages, loading, voice.captions]);

  /// `countMessage`: false when saving voice lines only (no message was sent)
  async function storeHistory(prevMessages: any, { countMessage = true } = {}) {
    voiceLinesUnsaved.current = false;
    /// update the message count
    if (!isPopUp && countMessage) {
      userDetailContext?.handleChange("totalMessageCount")(
        userDetails?.totalMessageCount + 1
      );
      const percent =
        ((userDetails?.totalMessageCount + 1) /
          userDetails?.plan?.messageLimit) *
        100;

      /// store the percentage of message sent by user
      userDetailContext?.handleChange("percent")(percent);
    }

    // Combine messages with sources from both arrays
    const messagesWithSources = prevMessages.map(
      (timeMsg: any, index: number) => {
        const correspondingMessage = messages[index];
        return {
          ...timeMsg,
          // Include sources if they exist in the messages array
          ...(correspondingMessage?.sources && {
            sources: correspondingMessage.sources,
          }),
        };
      }
    );

    /// store/update the chathistory
    const store = await fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/chathistory`,
      {
        method: "POST",
        body: JSON.stringify({
          chatbotId: chatbot.id,
          messages: messagesWithSources,
          userId: !isPopUp ? cookies.userId : userId,
          sessionID: threadID,
          sessionStartDate,
          sessionEndDate: getDate(),
          initialMessageLength: botSettings?.initialMessage?.length,
          email: cookies?.[`leadDetails-${chatbot.id}`]
            ? cookies?.[`leadDetails-${chatbot.id}`]
            : "Anonymous",
        }),
      }
    );

    const data = await store.json();
    chatHistoryId.current = data?.id;

    /// store the lead if new session
    if (cookies?.[`leadDetails-${chatbot.id}`]) {
      try {
        const res = await fetch(
          `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/lead`,
          {
            method: "POST",
            body: JSON.stringify({
              chatbotId: chatbot.id,
              userId: !isPopUp ? cookies.userId : userId,
              leadDetails: { email: cookies?.[`leadDetails-${chatbot.id}`] },
              sessionId: threadID,
              id: data?.id,
            }),
            next: { revalidate: 0 },
          }
        );
        if (res.ok) {
          const data = await res.json();
        }
      } catch (error) {
        console.log("Error while storing lead details", error);
      }
    }
  }

  const onChange = (newValue: number) => {
    botSettingContext?.handleChange("temperature")(newValue);
  };

  /// handle the user message stream (Responses API)
  const handleReadableStream = (body: ReadableStream<Uint8Array>) => {
    const stream = new ResponseStream(body);

    // Voice mode hears about each reply once: "completed" can fire twice
    // (response.completed, then [DONE]). Ignored while voice mode is off.
    let replyText = "";
    let replyEngine: boolean | null = null; // for voice mode's latency log (#116)
    let voiceToldDone = false;
    const voiceReplyDone = (text: string) => {
      if (voiceToldDone) return;
      voiceToldDone = true;
      voice.replyDone(text, replyEngine);
    };

    // The reply's bubble appears with its first words. The stream announces
    // the message as soon as the turn starts, often seconds before any text
    // (the agent is still looking things up); until then the typing dots stay.
    let bubbleDue = false;
    const showBubble = () => {
      if (!bubbleDue) return;
      bubbleDue = false;
      handleTextCreated();
    };

    stream.on("textCreated", () => {
      bubbleDue = true;
    });
    stream.on("textDelta", (delta: any) => {
      if (delta?.value != null) replyText += delta.value;
      if (delta?.value) showBubble();
      if (bubbleDue) return; // nothing to show yet
      handleTextDelta(delta);
    });
    // A reply with no text (e.g. only an agent trace) still gets its message,
    // before the handlers below attach sources and metadata to it.
    stream.on("completed", showBubble);
    stream.on("completed", () => voiceReplyDone(replyText));
    stream.on("error", () => voiceReplyDone(""));
    // Registered after the handlers above, so a bubble shown on "completed" is closed too.
    stream.on("completed", () => (replyBubbleOpen.current = false));
    stream.on("error", () => (replyBubbleOpen.current = false));

    stream.on("agentMeta", (meta) => {
      currentAgentMeta.current = meta;
      replyEngine = meta.engine ?? null;
    });

    stream.on("requiresAction", ({ responseId, toolCalls }) => {
      // Keep loading spinner visible while tools execute and response comes back
      handleRequiresAction(responseId, toolCalls);
    });

    stream.on("completed", () => {
      setMessagesTime((prev: any) => {
        const updatedPrev = [...prev];
        return updatedPrev;
      });

      // Add tool sources to the actual messages array and store history after
      if (currentToolSources.current.length > 0) {
        const toolSourcesToAdd = [...currentToolSources.current];

        setMessages((prevMessages: any) => {
          const updatedMessages = [...prevMessages];
          for (let i = updatedMessages.length - 1; i >= 0; i--) {
            if (updatedMessages[i].role === "assistant") {
              updatedMessages[i] = { ...updatedMessages[i], sources: toolSourcesToAdd };
              break;
            }
          }
          return updatedMessages;
        });

        setMessagesTime((prevTime: any) => {
          const updatedTime = [...prevTime];
          for (let i = updatedTime.length - 1; i >= 0; i--) {
            if (updatedTime[i].role === "assistant") {
              updatedTime[i] = { ...updatedTime[i], sources: toolSourcesToAdd };
              break;
            }
          }
          storeHistory(updatedTime);
          return updatedTime;
        });

        currentToolSources.current = [];
      } else {
        setMessagesTime((prevTime: any) => {
          storeHistory(prevTime);
          return prevTime;
        });
      }

      // Attach deepagents trace/approval metadata to the last assistant
      // message, same pattern as sources above. No-op entirely on the
      // legacy OpenAI path since agentMeta is never emitted there.
      if (currentAgentMeta.current) {
        const agentMetaToAdd = currentAgentMeta.current;
        setMessages((prevMessages: any) => {
          const updatedMessages = [...prevMessages];
          for (let i = updatedMessages.length - 1; i >= 0; i--) {
            if (updatedMessages[i].role === "assistant") {
              updatedMessages[i] = { ...updatedMessages[i], agentMeta: agentMetaToAdd };
              break;
            }
          }
          return updatedMessages;
        });
        currentAgentMeta.current = null;
      }
    });

    stream.on("error", ({ message: errMsg }) => {
      console.error("ResponseStream error:", errMsg);
      setLoading(false);
    });

    stream.start();
  };

  // handleRequiresAction - handle function calls
  const handleRequiresAction = async (responseId: string, toolCalls: any[]) => {
    previousResponseId.current = responseId;

    const userID = !isPopUp ? cookies.userId : userId;
    const toolSources: any[] = [];
    const collectedImageUrls: string[] = [];

    const toolCallOutputs = await Promise.all(
      toolCalls.map(async (toolCall: any) => {
        // Normalise shape so functionCallHandler still works
        const normalised = {
          type: "function" as const,
          id: toolCall.id,
          function: { name: toolCall.name, arguments: toolCall.arguments },
        };
        const result = await functionCallHandler(
          normalised,
          chatbot.id,
          userID,
          messages,
          webSearch
        );

        let parsedResult = result;
        if (typeof result === "string") {
          try { parsedResult = JSON.parse(result); } catch { /* not JSON */ }
        }

        if (parsedResult?.data && Array.isArray(parsedResult.data)) {
          parsedResult.data.forEach((item: any) => {
            let sourceName = item.source;
            if (item.source === "file" && item.filename) {
              sourceName = `file - ${item.filename}`;
            }
            if (typeof item.score !== "undefined") {
              sourceName += ` (score: ${item.score.toFixed ? item.score.toFixed(3) : item.score})`;
            }
            const imgFromMeta = String(item.image_path || "").trim();
            const imgFromHtml = String(item.content || "").match(
              /<img\s+src=([^\s>]+)/i
            );
            const imgUrl = imgFromMeta || (imgFromHtml?.[1] || "").replace(/["']/g, "");
            if (imgUrl && /^https?:\/\//i.test(imgUrl)) {
              collectedImageUrls.push(imgUrl);
            }
            toolSources.push({
              source: sourceName,
              content: item.content,
              metadata: item.dimensions || {},
              source_url: item.source_url || "",
              score: item.score || 0,
            });
          });
        } else {
          toolSources.push({
            source: toolCall.name || "Function Call",
            content: typeof result === "string" ? result : JSON.stringify(result, null, 2),
          });
        }

        if (parsedResult?.data && Array.isArray(parsedResult.data)) {
          return {
            /// item.content is a string for retrieval (a chunk of text) but an
            /// ARRAY of objects for the shopify tools - the product list, the
            /// order list. join() stringified those as "[object Object]", so the
            /// model was handed fourteen [object Object] in place of the
            /// catalogue and answered with invented products, taking their shape
            /// from whatever example its prompt demonstrated. Retrieval was
            /// unaffected only because its content was already a string.
            output: parsedResult.data
              .map((item: any) =>
                typeof item.content === "string"
                  ? item.content
                  : JSON.stringify(item.content)
              )
              .join("\n"),
            tool_call_id: toolCall.id,
          };
        }
        return { output: result, tool_call_id: toolCall.id };
      })
    );

    currentToolSources.current = toolSources;
    submitActionResult(responseId, toolCallOutputs, collectedImageUrls);
  };

  const submitActionResult = async (
    responseId: string,
    toolCallOutputs: any,
    imageUrls: string[] = []
  ) => {
    const res: any = await fetch(
      `/api/assistants/threads/${threadID}/actions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assistantId: chatbot?.id,
          previousResponseId: responseId,
          toolCallOutputs,
          imageUrls,
        }),
      }
    );
    handleReadableStream(res.body);
  };

  // textCreated - create new assistant message
  const handleTextCreated = () => {
    setLoading(false);
    appendMessage("assistant", "");
    replyBubbleOpen.current = true;
  };

  // textDelta - append text to last assistant message
  const handleTextDelta = (delta: any) => {
    if (delta.value != null) {
      appendToLastMessage(delta.value);
    }
    if (delta.annotations != null) {
      annotateLastMessage(delta.annotations);
    }
  };

  /// After an approval/rejection resolves, resumeAgent's real reply (the
  /// actual outcome text + updated trace) was being thrown away entirely —
  /// the card just vanished and the stale pre-approval bubble was left
  /// looking like the final answer. Append the real reply as its own
  /// message, with its own trace/approval metadata, same as a normal turn.
  const handleApprovalResolved = (result?: {
    text: string;
    trace: any[];
    pendingApprovalId?: string;
    leadChangeId?: string;
    steps?: any[];
    ms?: number;
  }) => {
    if (!result?.text) return;
    appendMessage("assistant", result.text);
    setMessages((prevMessages: any) => {
      const updatedMessages = [...prevMessages];
      for (let i = updatedMessages.length - 1; i >= 0; i--) {
        if (updatedMessages[i].role === "assistant") {
          updatedMessages[i] = {
            ...updatedMessages[i],
            agentMeta: {
              trace: result.trace ?? [],
              pendingApprovalId: result.pendingApprovalId ?? null,
              leadChangeId: result.leadChangeId ?? null,
              steps: result.steps ?? [],
              ms: result.ms ?? null,
            },
          };
          break;
        }
      }
      return updatedMessages;
    });
  };

  /// append the message
  const appendMessage = (role: string, text: string, sources?: any[]) => {
    setMessages((prevMessages: [{ role: string; content: string }]) => [
      ...prevMessages,
      { role, content: text },
    ]);
    /// setting the response time when completed
    setMessagesTime((prev: any) => [
      ...prev,
      {
        role,
        content: text,
        messageTime: getDate(),
        sources: sources || undefined,
      },
    ]);
  };

  const appendToLastMessage = (text: string, sources?: any[]) => {
    // console.log("📝 appendToLastMessage called:", {
    //   text: text.substring(0, 50),
    //   sources,
    // });

    setMessages((prevMessages: [{ role: string; content: string }]) => {
      const lastMessage = prevMessages[prevMessages.length - 1];
      const updatedLastMessage = {
        ...lastMessage,
        content: lastMessage.content + text,
      };
      return [...prevMessages.slice(0, -1), updatedLastMessage];
    });

    /// setting the response time when completed
    setMessagesTime((prev: any) => {
      const lastMessage = prev[prev.length - 1];
      const updatedLastMessage = {
        ...lastMessage,
        content: lastMessage.content + text,
        // Update sources if provided
        ...(sources && { sources: sources }),
      };
      // console.log(
      //   "📝 appendToLastMessage updated messagesTime:",
      //   updatedLastMessage
      // );
      return [...prev.slice(0, -1), updatedLastMessage];
    });
  };

  const annotateLastMessage = (annotations: any) => {
    setMessages((prevMessages: any) => {
      const lastMessage = prevMessages[prevMessages.length - 1];
      const updatedLastMessage = {
        ...lastMessage,
      };
      annotations.forEach((annotation: any) => {
        if (annotation.type === "file_path") {
          updatedLastMessage.content = updatedLastMessage.content.replaceAll(
            annotation.text,
            `/api/files/${annotation.file_path.file_id}`
          );
        }
      });
      return [...prevMessages.slice(0, -1), updatedLastMessage];
    });
  };

  /// send the user message
  const sendMessage = async (text: string, inputMode: InputMode = "text") => {
    const res: any = await fetch(
      `/api/assistants/threads/${threadID}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content: text,
          assistantId: chatbot?.id,
          inputMode,
          // Only the embedded widget: lets the assistant link this browser's earlier chats.
          visitorId: isPopUp ? visitorIdFor(chatbot?.id) : undefined,
        }),
      }
    );
    handleReadableStream(res.body);
  };

  /// Why a message can't be sent right now, or null if it can.
  const sendBlockedReason = (): string | null => {
    if (isPlanNotification) return "Please contact administrator to renew the plan";
    /// the session is created by POST /api/assistants/threads on mount.
    /// Sending before it resolves produced a request to
    /// /api/assistants/threads//messages, which 308s to
    /// /api/assistants/threads/messages and 404s, leaving the UI stuck on
    /// the typing indicator with no error shown.
    if (!threadID) return "Still connecting, please try again in a moment";
    return null;
  };

  /// Sends one user message, typed or spoken in voice mode, through the same
  /// plan check and send path. Resolves true once it has been sent.
  const submitMessage = async (text: string, inputMode: InputMode): Promise<boolean> => {
    const blocked = sendBlockedReason();
    if (blocked) {
      message.error(blocked);
      return false;
    }
    setLoading(true);
    const tempUserMessageTime = getDate();
    /// spoken messages carry inputMode so the mic marker is saved in history
    const spoken = inputMode === "voice" ? { inputMode } : {};
    /// set the user query
    setMessages((prev: any) => [
      ...prev,
      { role: "user", content: text, ...spoken },
    ]);
    setMessagesTime((prev: any) => [
      ...prev,
      { role: "user", content: text, messageTime: tempUserMessageTime, ...spoken },
    ]);

    const filterUserId = !isPopUp ? cookies?.userId : userId;
    const response = await fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/account/user/details?userId=${filterUserId}`,
      {
        method: "GET",
        next: { revalidate: 0 },
      }
    );

    const userDetails = await response.json();

    if (userDetails?.message === JWT_EXPIRED) {
      message.error(AUTHORIZATION_FAILED).then(() => {
        window.location.href = "/account/login";
      });
      return false;
    }

    /// check if user can chat or not
    const userChatCountTillNow = userDetails?.userDetails?.totalMessageCount;
    const userPlanMessageLimit = userDetails?.plan?.messageLimit;
    if (userChatCountTillNow + 1 > userPlanMessageLimit) {
      message.error(
        "Sorry you have exceeded the chat limit. PLease upgrade your plan"
      );
      setLoading(false);
      return false;
    }
    try {
      await sendMessage(text, inputMode);
      return true;
    } catch (e: any) {
      console.log(
        "Error while getting completion from custom chatbot",
        e,
        e.message
      );
      return false;
    }
  };

  /// get the chatbase response
  async function getReply(event: any) {
    if (event.key === "Enter" || event === "click") {
      if (userQuery.trim() == "") {
        message.error("Please enter the message");
        return;
      }
      const blocked = sendBlockedReason();
      if (blocked) {
        message.error(blocked);
        return;
      }
      /// clear the response
      setUserQuery("");
      /// in voice mode a typed send stops the bot speaking and its reply is spoken
      if (voice.running) voice.typedSend(userQuery);
      else await submitMessage(userQuery, "text");
    }
  }

  /// refresh the chat window
  const refreshChat = () => {
    previousResponseId.current = null;
    setMessages([]);
    setMessagesTime([]);
    setSelectedSources([]);
    setSourceVisible(false);
    setLeadDetails({
      name: "",
      email: "",
      number: "",
    });

    /// check if chat window is opened from popup
    if (isPopUp) {
      initialMessage?.map((message: string, index: number) => {
        setMessages((prevMessages: any) => [
          ...prevMessages,
          {
            role: "assistant",
            content: message,
          },
        ]);

        setMessagesTime((prevMessages: any) => [
          ...prevMessages,
          {
            role: "assistant",
            content: message,
            messageTime: getDate(),
            messageType: "initial",
          },
        ]);
      });
    } else {
      userDetailContext?.handleChange("isLeadFormSubmitted")(false);
      botSettings?.initialMessage?.map((message: string, index: number) => {
        setMessages((prevMessages: any) => [
          ...prevMessages,
          {
            role: "assistant",
            content: message,
          },
        ]);

        setMessagesTime((prevMessages: any) => [
          ...prevMessages,
          {
            role: "assistant",
            content: message,
            messageTime: getDate(),
            messageType: "initial",
          },
        ]);
      });
    }
    setThreadId();
    setSessionStartDate(getDate());
  };

  /// to copy chatbot Id
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(chatbot?.id);
      message.success("ID copied to clipboard");
    } catch (err: any) {
      message.error("Copy Failed!", err.message);
    }
  };

  // To check if phone number is valid or not

  function getPhoneNumberLength(value: any, country: any) {
    const pn = parsePhoneNumber(value, {
      regionCode: country.iso2,
    });

    // const numberInfo = pn.toJSON();
    setIsNumberValid(pn.valid);
    return pn.valid;
  }

  /// function for submitting lead
  const submitLeadDetail = async () => {
    setLeadError("");

    try {
      // if(emailError =)
      if (
        (leadFields?.name.isChecked && leadDetails.name === "") ||
        (leadFields?.email.isChecked && leadDetails.email === "") ||
        (leadFields?.number.isChecked && leadDetails.number === "")
      ) {
        setLeadError("Please, fill out all required  fields.");
        return;
      }

      if (
        nameError !== "" ||
        emailError !== "" ||
        numberError !== "" ||
        validNumberError !== ""
      )
        return;

      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/api/lead`,
        {
          method: "POST",
          body: JSON.stringify({
            chatbotId: chatbot.id,
            userId: !isPopUp ? cookies.userId : userId,
            leadDetails: leadDetails,
            sessionId: threadID,
            id: chatHistoryId.current,
          }),
          next: { revalidate: 0 },
        }
      );

      if (!res.ok) {
        throw await res.json();
      }
      /// Store the cookie

      setCookies(
        `leadDetails-${chatbot.id}`,
        leadDetails.email ? leadDetails.email : "N/A",
        {
          expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 60), // 60 days
          path: "/",
        }
      );

      // message.success(data?.message);
      if (isPopUp) {
        setIsLeadFormSubmitted(true);
      }

      userDetailContext?.handleChange("isLeadFormSubmitted")(true);
    } catch (error) {}
  };

  /// function for skipping lead detail

  const skipLeadDetail = () => {
    setSkipLeadForm(true);
  };

  // For checking whether iframe is loaded or not
  useEffect(() => {
    // Create a URLSearchParams object from the current URL's search string
    const params = new URLSearchParams(window.location.search);

    // Get the value of the 'guide' query parameter
    const guideValue = params.get("source");

    const iframeLoaded = guideValue == "web";
    setiFrameLoaded(iframeLoaded);
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setInnerWidth(
        isPopUp && window.innerWidth < 767 && window.innerWidth != 400
      );
    };

    handleResize(); // Set initial window width
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [isPopUp]);

  // track simple mobile breakpoint (<767px) used for tab/mobile view switching
  useEffect(() => {
    const handleMobileResize = () => setIsMobileDevice(window.innerWidth < 767);
    handleMobileResize();
    window.addEventListener("resize", handleMobileResize);
    return () => window.removeEventListener("resize", handleMobileResize);
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setInnerWidth(
        isPopUp && window.innerWidth < 767 && window.innerWidth != 400
      );
    };

    /// setting the microphone
    // if (!isPopUp) {
    //   setupMicrophone();
    // } else {
    //   setupMicrophonePopup();
    // }

    handleResize(); // Set initial window width
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [isPopUp]);

  useEffect(() => {
    /// when microphone is ready connect to deepgram
    const micReady = microphoneState === MicrophoneState.Ready && !isPopUp;
    const micReadyPopup =
      microphoneStatePopup === MicrophoneState.Ready && isPopUp;

    if (micReady) {
      connectToDeepgram({
        model: "nova-2",
        interim_results: true,
        smart_format: true,
        filler_words: true,
        utterance_end_ms: 3000,
        language: language,
      });
    } else if (micReadyPopup) {
      connectToDeepgramPopup({
        model: "nova-2",
        interim_results: true,
        smart_format: true,
        filler_words: true,
        utterance_end_ms: 3000,
        language: language,
      });
    }
  }, [
    microphoneState,
    microphoneStatePopup,
    language,
    isPopUp,
    connectToDeepgram,
    connectToDeepgramPopup,
  ]);

  // toggle sheetOpen to drive slide-up animation when sourceVisible toggles
  useEffect(() => {
    if (isMobileDevice && sourceVisible) {
      // slight delay to allow mount then animate
      setTimeout(() => setSheetOpen(true), 10);
    } else {
      setSheetOpen(false);
    }
  }, [isMobileDevice, sourceVisible]);

  // Define onTranscript and onData outside the functions so they are accessible
  const onTranscript = (data: LiveTranscriptionEvent) => {
    const { is_final: isFinal, speech_final: speechFinal } = data;
    let thisCaption = data.channel.alternatives[0].transcript;

    if (isFinal && speechFinal && thisCaption !== "") {
      setUserQuery((caption) => {
        return caption + " " + thisCaption;
      });
    }
  };

  const onData = (e: any) => {
    if (e.data.size > 0) {
      if (!isPopUp) {
        connection?.send(e.data);
      } else {
        connectionPopup?.send(e.data);
      }
    }
  };

  /// keep the connection alive once it starts
  useEffect(() => {
    /// run the interval every 10 seconds to keep the connection alive
    const interval = setInterval(() => {
      if (!isPopUp) {
        if (connection?.isConnected()) {
          connection.keepAlive();
        }
      } else if (connectionPopup?.isConnected()) {
        connectionPopup.keepAlive();
      }
    }, 8000);

    return () => clearInterval(interval);
  }, [connection, connectionPopup, isPopUp]);

  const startTranscription = async () => {
    if (!microphone && !isPopUp) return;
    if (!microphonePopup && isPopUp) return;
    if (!connection && !isPopUp) return;
    if (!connectionPopup && isPopUp) return;

    if (!isPopUp) {
      startMicrophone();
    } else {
      startMicrophonePopup();
    }

    /// start the timer to display the time
    /// format the time as minutes and seconds
    let minutes = 0;
    let seconds = 0;

    timer.current = setInterval(() => {
      seconds += 1;
      if (seconds == 60) {
        minutes += 1;
        seconds = 0;
      }

      setRecordingDuration(`${minutes}:${seconds}`);
    }, 1000);

    // if (connectionState === LiveConnectionState.OPEN) {

    if (!isPopUp) {
      microphone.addEventListener(MicrophoneEvents.DataAvailable, onData);
      connection.addListener(LiveTranscriptionEvents.Transcript, onTranscript);
    } else {
      microphonePopup.addEventListener(MicrophoneEvents.DataAvailable, onData);
      connectionPopup.addListener(
        LiveTranscriptionEvents.Transcript,
        onTranscript
      );
    }
    // }
  };

  const stopTranscription = () => {
    // if (connection && !isPopUp) {
    //   connection.removeListener(
    //     LiveTranscriptionEvents.Transcript,
    //     onTranscript
    //   );
    // } else if (connectionPopup && isPopUp) {
    //   connectionPopup.removeListener(
    //     LiveTranscriptionEvents.Transcript,
    //     onTranscript
    //   );
    // }

    if (microphone && !isPopUp) {
      microphone.removeEventListener(MicrophoneEvents.DataAvailable, onData);
    } else if (microphonePopup && isPopUp) {
      microphonePopup.removeEventListener(
        MicrophoneEvents.DataAvailable,
        onData
      );
    }

    /// stop the timer and clear the interval
    setRecordingDuration("0:00");
    clearInterval(timer.current);

    if (!isPopUp) {
      stopMicrophone();
    } else {
      stopMicrophonePopup();
    }
  };

  return (
    <div className={`chat-container ${innerWidth && "embed-chat-container"} ${!isPopUp ? "tc-v2" : ""}`}>
      {!isPopUp && (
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
      )}
      {/* 
        <Modal
          title="Upgrade Now to create new Chatbots!"
          open={isPlanNotification}
          onCancel={() => {}}
          footer={[
            <Button key="submit" type="primary" onClick={handleUpgradePlan}>
              Upgrade Now
            </Button>,
          ]}
          closable={false}
          centered
          className="subscription-expire-popup"
          width={800}
        >
          <p>Upgrade now to access your chatbots!</p>
        </Modal> */}

      {!isPopUp && isMobileDevice && (
        <ul className="mobile-options-container">
          <li
            className={`${mobileScreen === "playground" ? "active" : ""}`}
            value={"playground"}
            onClick={() => setMobileScreen("playground")}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ")
                setMobileScreen("playground");
            }}
          >
            <h3 className="option">Playground</h3>
          </li>
          <li
            className={`${mobileScreen === "chatbot-details" ? "active" : ""}`}
            value={"chatbot-details"}
            onClick={() => setMobileScreen("chatbot-details")}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ")
                setMobileScreen("chatbot-details");
            }}
          >
            <h3 className="option">Chatbot Details</h3>
          </li>
        </ul>
      )}

      {/*------------------------------------------left-section----------------------------------------------*/}
      {!isPopUp &&
        // on desktop show chatbot details when enabled, on mobile show it only when selected
        ((!isMobileDevice && showChatbotDetails) ||
          (isMobileDevice && mobileScreen === "chatbot-details")) && (
          <aside className="chatbot-details tc-aside">
            <section className="tc-card">
              <h2 className="tc-h">Assistant details</h2>
              <div className="tc-row">
                <span>Status</span>
                <span className="tc-ok">
                  <i aria-hidden="true" /> Trained
                </span>
              </div>
              <div className="tc-row">
                <span>Assistant ID</span>
                <button className="tc-id" onClick={handleCopy} title="Copy assistant ID">
                  {String(chatbot?.id ?? "").slice(0, 8)}…
                  <Image src={copyIcon} alt="" width={14} height={14} />
                </button>
              </div>
              <div className="tc-row">
                <span>Model</span>
                <span>{botSettings?.model || "—"}</span>
              </div>
              <div className="tc-row">
                <span>Knowledge</span>
                <span>
                  {Number(botSettings?.numberOfCharacterTrained ?? 0).toLocaleString()} characters
                </span>
              </div>
              <div className="tc-row">
                <span>Visibility</span>
                <span>{botSettings?.botVisibility || botSettings?.visibility || "Public"}</span>
              </div>
              <div className="tc-row">
                <span>Last trained</span>
                <span>{botSettings?.lastTrained ? formatTimestamp(botSettings?.lastTrained) : "—"}</span>
              </div>
              <div className="tc-creativity">
                <div className="tc-creativity__top">
                  <span>Creativity</span>
                  <b>{typeof botSettings?.temperature === "number" ? botSettings.temperature.toFixed(1) : "0.0"}</b>
                </div>
                <div className="tc-bar" aria-hidden="true">
                  <span
                    style={{
                      width: `${Math.round((typeof botSettings?.temperature === "number" ? botSettings.temperature : 0) * 100)}%`,
                    }}
                  />
                </div>
                <div className="tc-creativity__scale">
                  <span>Exact</span>
                  <span>Creative</span>
                </div>
              </div>
            </section>
            <section className="tc-card">
              <h2 className="tc-h">Quick actions</h2>
              <div className="tc-actions">
                {[
                  { label: "Retrain", tone: "blue", glyph: <SyncOutlined />, go: () => botContext?.handleChange("editChatbot")("sources") },
                  { label: "Embed code", tone: "mint", glyph: <CodeOutlined />, go: () => botContext?.handleChange("editChatbot")("embedSite") },
                  {
                    label: "Instructions",
                    tone: "lav",
                    glyph: <EditOutlined />,
                    go: () => {
                      botContext?.handleChange("chabotSettings")("model");
                      botContext?.handleChange("editChatbot")("settings");
                    },
                  },
                  {
                    label: "Widget look",
                    tone: "peach",
                    glyph: <BgColorsOutlined />,
                    go: () => {
                      botContext?.handleChange("chabotSettings")("chatInterface");
                      botContext?.handleChange("editChatbot")("settings");
                    },
                  },
                ].map((a) => (
                  <button key={a.label} className={`tc-action tc-action--${a.tone}`} onClick={a.go}>
                    <span aria-hidden="true">{a.glyph}</span>
                    {a.label}
                  </button>
                ))}
              </div>
            </section>
          </aside>
        )}
      {/*------------------------------------------right-section----------------------------------------------*/}
      {(!isMobileDevice || mobileScreen === "playground") && (
        <div
          className={`messages-section ${iframeLoaded ? "iframe" : ""} ${
            innerWidth && "embed-messages-section"
          } ${voice.active ? "voice-on" : ""}`}
          data-voice-status={voice.active ? (voice.starting ? "starting" : voice.status) : undefined}
          style={{
            backgroundColor: botSettings?.theme === "dark" ? "black" : "",
            // When showChatbotDetails is false, force 30% width; otherwise let SCSS handle sizing
            ...(!showChatbotDetails && !isMobileDevice ? { width: "30%" } : {}),
          }}
        >
          {/* Voice mode's ambient glow, behind everything; it follows the status (voice-mode.scss). */}
          {voice.active && <div className="voice-ambient" aria-hidden="true" />}
          <div className="header">
            <div className="chatbot-name-container">
              <Image
                src={
                  isPopUp
                    ? profilePictureUrl
                      ? profilePictureUrl
                      : ChatBotIcon
                    : botSettings?.profilePictureUrl
                    ? botSettings?.profilePictureUrl
                    : ChatBotIcon
                }
                alt="bot-img"
                width={40}
                height={40}
                style={{ borderRadius: "50%" }}
              />
              <h1 className={`${isPopUp ? "popup-heading" : ""}`}>
                {isPopUp
                  ? `${chatbotDisplayName}`
                  : botSettings?.chatbotDisplayName}
              </h1>
            </div>

            <div className="action-btns">
              {/* <Image src={refreshBtn} alt="refresh-btn" onClick={refreshChat} /> */}
              {/* <Image src={exportBtn} alt="export-btn" /> */}
              <Icon
                Icon={RefreshBtn}
                click={refreshChat}
                className={botSettings?.theme === "dark" ? "color-white" : ""}
              />

              {/* this is used for printing the chats initially it will be hidden but on print it will be visible*/}
              <PrintingChats
                ref={tempRef}
                messages={messages}
                messagesTime={messagesTime}
              />

              {/* If chatbot is opened from popup then add the close embed bot button */}
              {isPopUp && (
                <Icon
                  Icon={CloseEmbedBotIcon}
                  click={() => {
                    const btn = document.getElementById("chat-frame-widget");
                    voice.stop(); // closing the widget turns voice mode off
                    // Send a message to the parent
                    window.parent.postMessage("disable-iframe", "*");
                  }}
                  className={botSettings?.theme === "dark" ? "color-white" : ""}
                />
              )}

              {/* If the chatbot is embeded remove the print chat button */}
              {!isPopUp && (
                <ReactToPrint
                  trigger={() => {
                    return (
                      <button style={{ border: "none", background: "none" }}>
                        <Icon
                          Icon={ExportBtn}
                          className={
                            botSettings?.theme === "dark" ? "color-white" : ""
                          }
                        />
                      </button>
                    );
                  }}
                  content={() => tempRef.current}
                />
              )}
            </div>
          </div>

          <hr />
          <div
            className={`conversation-container ${
              innerWidth && "embed-conversation-container"
            }`}
            ref={chatWindowRef}
          >
            {messages.map((message: any, index: any) => {
              if (message.role == "assistant")
                return (
                  <React.Fragment key={index}>
                    <div
                      className="assistant-message-container"
                      style={{
                        marginTop:
                          `${messagesTime[index]?.messageType}` === "initial"
                            ? "10px"
                            : undefined, // voice-mode.scss spaces back-to-back bot bubbles

                        position:
                          messagesTime[index]?.messageType === "initial"
                            ? "unset"
                            : "relative",
                      }}
                    >
                      {message.agentMeta?.trace?.length > 0 && (
                        <>
                          <AgentTrace
                            trace={message.agentMeta.trace}
                            pendingApprovalId={message.agentMeta.pendingApprovalId}
                            steps={message.agentMeta.steps ?? []}
                            ms={message.agentMeta.ms ?? null}
                          />
                          {message.agentMeta.pendingApprovalId && (
                            <AgentApprovalSlot
                              chatbotId={chatbot.id}
                              userId={!isPopUp ? cookies.userId : userId}
                              threadId={threadID}
                              onResolved={handleApprovalResolved}
                            />
                          )}
                          {message.agentMeta.trace.find(
                            (t: any) => t.subagent === "lead-agent"
                          ) && (
                            <RememberedNote
                              fact={
                                message.agentMeta.trace.find(
                                  (t: any) => t.subagent === "lead-agent"
                                )?.task || "new contact details"
                              }
                              changeId={message.agentMeta.leadChangeId ?? null}
                            />
                          )}
                        </>
                      )}
                      <MessageContent
                        className="assistant-message"
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          backgroundColor:
                            botSettings?.theme === "dark" ? "#3d3833" : "",
                          color: botSettings?.theme === "dark" ? "#fffdf9" : "",
                        }}
                        content={message.content}
                      />
                      {messagesTime[index]?.messageType !== "initial" && (
                        <div className="time">
                          {messagesTime[index]?.messageTime}
                        </div>
                      )}
                      {(messages[index + 1] === undefined ||
                        messages[index + 1].role == "user") && (
                        <div className="like-dislike-container">
                          <Image
                            src={likeIcon}
                            alt="like-icon"
                            onClick={() => openChatbotModal(index, "like")}
                          />
                          <Image
                            src={dislikeIcon}
                            alt="dislike-icon"
                            onClick={() => openChatbotModal(index, "dislike")}
                          />
                          {/* Only show sources button if sources are available */}
                          {message.sources && message.sources?.length > 0 && (
                            <button
                              className="sources-btn"
                              onClick={() => {
                                /// hide the chatbot Details
                                setShowChatbotDetails(false);
                                handleShowSources(message.sources);
                              }}
                              aria-label="Sources"
                            >
                              <Image
                                src={SourcesDots}
                                alt="sources-icon"
                                width={32}
                                height={32}
                              />
                              Sources
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    <ChatbotNameModal
                      open={open}
                      setOpen={setOpen}
                      chatbotText={feedbackText}
                      setChatbotText={setfeedbackText}
                      handleOk={handleOk}
                      forWhat="feedback"
                    />
                  </React.Fragment>
                );
              else
                return (
                  <div className="user-message-container" key={index}>
                    <div
                      className="user-message"
                      style={{
                        backgroundColor: botSettings?.userMessageColor
                          ? botSettings?.userMessageColor
                          : userMessageColor,
                      }}
                    >
                      {isSpoken(message, messagesTime[index]) && <VoiceInputMarker />}
                      {message.content}
                    </div>
                    <div className="time">
                      {messagesTime[index]?.messageTime}
                    </div>
                  </div>
                );
            })}
            {/* Voice mode live captions: what the visitor and the bot are
                saying right now, in the order they started. The visitor's
                stays up while the bot answers; both become thread lines when
                the turn ends (a spoken request leaves sooner, as a message). */}
            {voice.captions.map((caption) =>
              caption.who === "bot" ? (
                <div key="bot" className="assistant-message-container voice-caption">
                  <div className="assistant-message" aria-live="polite">
                    {caption.text}
                  </div>
                </div>
              ) : (
                <div key="visitor" className="user-message-container voice-caption">
                  <div
                    className="user-message"
                    aria-live="polite"
                    style={{
                      backgroundColor: botSettings?.userMessageColor
                        ? botSettings?.userMessageColor
                        : userMessageColor,
                    }}
                  >
                    <VoiceInputMarker />
                    {caption.text}
                  </div>
                </div>
              )
            )}
            {loading == false &&
              // isPopUp &&
              !isLeadFormSubmitted &&
              !userDetails?.isLeadFormSubmitted &&
              !skipLeadForm &&
              !cookies?.[`leadDetails-${chatbot.id}`] &&
              messages.length > 1 &&
              messages.length % 2 == 1 &&
              userLeadDetails !== "do-not-collect" &&
              botSettings?.userDetails !== "do-not-collect" && (
                <div className="lead-generation-container">
                  <h2>
                    {leadTitle ? leadTitle : "Let us know how to contact you"}
                  </h2>

                  <div className="collect-details">
                    {leadFields?.name.isChecked == true && (
                      <div className="detail-field">
                        <p className="title">
                          {leadFields?.name.value
                            ? leadFields?.name.value
                            : "Name"}
                        </p>
                        <input
                          type="text"
                          className="title-input"
                          placeholder="Enter your name"
                          onChange={(e: any) => {
                            setLeadDetails({
                              ...leadDetails,
                              name: e.target.value,
                            });
                            setLeadError("");
                            setNameError("");
                          }}
                          onBlur={() => {
                            if (
                              leadFields?.name.isChecked == true &&
                              leadDetails.name === ""
                            ) {
                              setNameError("Please enter your name");
                              return;
                            }
                          }}
                          value={leadDetails.name}
                        />
                        <div className="lead-error">
                          <p>{nameError}</p>
                        </div>
                      </div>
                    )}

                    {leadFields?.email.isChecked == true && (
                      <div className="detail-field">
                        <p className="title">
                          {leadFields?.email.value
                            ? leadFields?.email.value
                            : "Email Address"}
                        </p>
                        <input
                          type="email"
                          className="title-input"
                          placeholder="Enter your email address"
                          onChange={(e) => {
                            setLeadDetails({
                              ...leadDetails,
                              email: e.target.value,
                            });
                            setLeadError("");
                            setEmailError("");
                          }}
                          onBlur={() => {
                            if (
                              leadFields?.email.isChecked == true &&
                              leadDetails.email === ""
                            ) {
                              setEmailError("Please enter your email");
                              return;
                            }
                            const pattern =
                              /^\w+([-+.']\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*$/;
                            //   message: "Invalid email address format",

                            /// validate email
                            const result = leadDetails.email?.match(pattern);

                            if (!result) {
                              setEmailError("Invalid email format.");
                            }
                          }}
                          value={leadDetails?.email}
                        />
                        <div className="lead-error">
                          <p>{emailError}</p>
                        </div>
                      </div>
                    )}

                    {leadFields?.number.isChecked == true && (
                      <div className="detail-field">
                        <p className="title">
                          {leadFields?.number.value
                            ? leadFields?.number.value
                            : "Phone Number"}
                        </p>
                        {/* <input
                          id="mobile_code"
                          type="text"
                          className="title-input"
                          placeholder="Enter your phone number..."
                          onChange={(e) => {
                            setLeadDetails({
                              ...leadDetails,
                              number: e.target.value,
                            });
                            setLeadError("");
                          }}
                          value={leadDetails?.number}
                        /> */}

                        <PhoneInput
                          country={
                            botDetails?.userCountry
                              ? botDetails?.userCountry
                              : userLocation
                          }
                          value={mobileNumber}
                          placeholder="Enter your phone number"
                          onChange={(phone, country: any) => {
                            // Process to format the phone number
                            const phoneWithoutCode = phone.startsWith(
                              `${country?.dialCode}`
                            )
                              ? phone.slice(`${country?.dialCode}`.length)
                              : phone;
                            const formattedPhone: any = `+${country?.dialCode}-${phoneWithoutCode}`;

                            setMobileNumber(phone);

                            setLeadDetails({
                              ...leadDetails,
                              number: formattedPhone,
                            });
                            setLeadError("");
                            setValidNumberError("");
                          }}
                          // onChange={(phone, country) =>
                          //   handlePhoneChange(phone, country)
                          // }
                          enableLongNumbers={true}
                          isValid={(value: any, country: any) =>
                            // isValidPhoneNumber(value, country)
                            getPhoneNumberLength(value, country)
                          }
                          onBlur={() => {
                            if (
                              leadFields?.number.isChecked == true &&
                              !isNumberValid
                            ) {
                              setValidNumberError("Please enter valid number");
                              return;
                            }
                          }}
                        />
                        <div className="lead-error">
                          <p>{validNumberError}</p>
                        </div>
                      </div>
                    )}
                    {leadError && (
                      <div className="lead-error">
                        <p>{leadError}</p>
                      </div>
                    )}
                  </div>

                  <div className="submit-skip-btn">
                    <Button
                      type="primary"
                      className="save-btn"
                      onClick={submitLeadDetail}
                    >
                      Submit
                    </Button>

                    {userLeadDetails !== "mandatory" &&
                      botSettings?.userDetails !== "mandatory" && (
                        <Button
                          type="text"
                          className="skip-btn"
                          onClick={skipLeadDetail}
                        >
                          Skip
                        </Button>
                      )}
                  </div>
                </div>
              )}
            {loading && response.length == 0 && (
              <div className="assistant-message-container">
                <div
                  className="assistant-message"
                  style={{
                    backgroundColor:
                      botSettings?.theme === "dark" ? "#3d3833" : "",
                    color: botSettings?.theme === "dark" ? "#fffdf9" : "",
                  }}
                >
                  <div className="typing-indicator">
                    <div className="dot"></div>
                    <div className="dot"></div>
                    <div className="dot"></div>
                  </div>
                </div>
              </div>
            )}
            {response && (
              <div className="assistant-message-container">
                <MessageContent
                  className="assistant-message"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    backgroundColor:
                      botSettings?.theme === "dark" ? "#3d3833" : "",
                    color: botSettings?.theme === "dark" ? "#fffdf9" : "",
                  }}
                  content={response}
                  isStreaming
                />
              </div>
            )}
          </div>
          <div className="suggested-messages">
            {/* if chatbot is opened from popup render the suggested messages from state */}
            {suggestedMessages?.map((message: any, index: any) => {
              return (
                <div
                  className="message"
                  key={index}
                  onClick={() => setUserQuery(message)}
                >
                  {message}
                </div>
              );
            })}
            {botSettings?.suggestedMessages?.map((message: any, index: any) => {
              return (
                <div
                  className="message"
                  key={index}
                  onClick={() => setUserQuery(message)}
                >
                  {message}
                </div>
              );
            })}
          </div>
          <a
            className="powered-by"
            target="_blank"
            href={`${
              chatbot?.id === "35910e5d-d751-4ba0-a52c-50d4c9302352"
                ? "https://www.creolestudios.com/?utm_source=ASGTG+Website&utm_medium=referral&utm_campaign=ASGTG"
                : "https://torri.ai"
            }`}
          >
            {chatbot?.id === "35910e5d-d751-4ba0-a52c-50d4c9302352"
              ? "Powered by Creole Studios"
              : "Powered by Torri.AI"}
          </a>
          {voice.active && (
            <div
              className="voice-status-strip"
              data-status={voice.starting ? "starting" : voice.status}
              role="status"
              aria-live="polite"
            >
              <span className="voice-wave" aria-hidden="true">
                <i />
                <i />
                <i />
                <i />
                <i />
              </span>
              <span className="voice-status-label">
                {voice.starting
                  ? "Starting voice mode…"
                  : VOICE_STATUS_LABEL[voice.status]}
              </span>
            </div>
          )}
          <div
            className="chat-question"
            style={{
              backgroundColor: botSettings?.theme === "dark" ? "#3d3833" : "",
            }}
          >
            <input
              style={{
                backgroundColor: botSettings?.theme === "dark" ? "#3d3833" : "",
                color: botSettings?.theme === "dark" ? "#fffdf9" : "",
              }}
              type="text"
              onKeyDown={getReply}
              onChange={(event) => {
                setUserQuery(event.target.value);
              }}
              placeholder={
                // isPopUp
                //   ? `Message ${chatbotName}`
                //   : botSettings?.messagePlaceholder
                // isPopUp
                //   ? `Message ${chatbotName}`
                //   : botSettings?.messagePlaceholder
                botSettings?.messagePlaceholder
                  ? botSettings?.messagePlaceholder
                  : messagePlaceholder
              }
              value={userQuery}
              disabled={loading || !threadID}
            />
            <div className="action-btns">
              {/* <button className="web-search-button">
              <Icon Icon={WebSearchIcon}></Icon>
              Search
            </button> */}
              <div
                className="send-record-container"
                style={{
                  backgroundColor:
                    botSettings?.userMessageColor &&
                    microphoneState === MicrophoneState.Open
                      ? botSettings?.userMessageColor
                      : userMessageColor,
                }}
              >
                {/*           
            {(MicrophoneState.Open === microphoneState && !isPopUp) ||
            (MicrophoneState.Open === microphoneStatePopup && isPopUp) ? (
              <>
                <Icon
                  Icon={CloseIcon}
                  click={() => {
                    if (
                      (microphoneState === MicrophoneState.Open && !isPopUp) ||
                      (microphoneStatePopup === MicrophoneState.Open && isPopUp)
                    )
                      stopTranscription();
                  }}
                />
                <span
                  style={{
                    color: botSettings?.theme === "dark" ? "#fffdf9" : "#fff",
                  }}
                >
                  {recordingDuration}
                </span>
              </>
            ) : (
              <Icon
                Icon={MicIcon}
                click={() => {
                  if (
                    (microphoneState === MicrophoneState.Ready && !isPopUp) ||
                    (microphoneStatePopup === MicrophoneState.Ready && isPopUp)
                  )
                    startTranscription();
                }}
              />
            )}
 */}
                {voiceModeOffered && (
                  <button
                    type="button"
                    className="icon voice-mode-btn"
                    aria-pressed={voice.active}
                    aria-label={voice.active ? "End voice mode" : "Start voice mode"}
                    title={voice.active ? "End voice mode" : "Talk to your assistant (voice mode)"}
                    onClick={() => (voice.active ? voice.stop() : voice.start())}
                    disabled={!threadID}
                  >
                    {voice.active ? (
                      <>
                        <Square size={12} fill="currentColor" aria-hidden="true" />
                        <span className="voice-end-label">End</span>
                      </>
                    ) : (
                      <AudioLines size={24} aria-hidden="true" />
                    )}
                  </button>
                )}
                <button
                  className="icon"
                  onClick={() => getReply("click")}
                  style={{
                    backgroundColor: botSettings?.userMessageColor
                      ? botSettings?.userMessageColor
                      : userMessageColor,
                  }}
                  disabled={loading || !threadID}
                >
                  <Image src={sendChatIcon} alt="send-chat-icon" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* sources div */}
      {sourceVisible && selectedSources.length > 0 && (
        <div
          className="sources-container"
          style={{
            // when showChatbotDetails is false set its width to 70% (desktop)
            ...(!showChatbotDetails && !isMobileDevice
              ? { width: "70%", minWidth: "70%" }
              : {}),
            // mobile: render as a bottom sheet overlay
            ...(isMobileDevice
              ? {
                  position: "fixed",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  width: "100%",
                  minWidth: "100%",
                  height: "72vh",
                  maxHeight: "92vh",
                  borderTopLeftRadius: "12px",
                  borderTopRightRadius: "12px",
                  boxShadow: "0 -8px 30px rgba(0,0,0,0.2)",
                  zIndex: 9999,
                  overflow: "auto",
                  // slide animation: start translated down, then slide up when sheetOpen
                  transform: sheetOpen ? "translateY(0)" : "translateY(100%)",
                  transition: "transform 260ms cubic-bezier(.2,.8,.2,1)",
                }
              : {}),
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "15px",
            }}
          >
            <h3
              style={{
                margin: 0,
                // color: "#2a4d8f",
                fontSize: "18px",
                fontWeight: 300,
              }}
              title={
                /^[\s]*<\s*/.test(String(sourcesContainerTitle))
                  ? "Back"
                  : undefined
              }
            >
              {sourcesContainerTitle.toLowerCase() !== "sources" && (
                <Image
                  src={BackIcon}
                  alt="back-icon"
                  onClick={() => setSourcesContainerTitle("sources")}
                  style={{ cursor: "pointer", userSelect: "none" }}
                />
              )}
              <Typography.Text
                strong
                ellipsis
                title={sourcesContainerTitle}
                style={{ maxWidth: 150 }}
              >
                {sourcesContainerTitle}
              </Typography.Text>
            </h3>

            <button
              onClick={() => {
                setSourceVisible(false);
                setShowChatbotDetails(true);
              }}
              style={{
                background: "none",
                border: "none",
                color: "#666",
                fontSize: "18px",
                cursor: "pointer",
                padding: "5px",
                justifyContent: "center",
                alignItems: "center",
                display: "flex",
              }}
            >
              <Image src={CloseBtn} alt="close-icon" />
            </button>
          </div>
          {/* <Sources data={selectedSources} /> */}

          <RelevanceBar />

          <HighlightedInfoPage
            data={
              activeRelevance === "All"
                ? selectedSources
                : selectedSources.filter((src: any) => {
                    const s = extractScoreFromSource(src);
                    if (s == null) return false;
                    const label = getRelevanceLabelForScore(s);
                    return activeRelevance === label;
                  })
            }
            chatbotId={chatbot.id}
            sourcesContainerTitle={sourcesContainerTitle}
            setSourcesContainerTitle={setSourcesContainerTitle}
          />
        </div>
      )}
    </div>
  );
}

export default ChatV2;
