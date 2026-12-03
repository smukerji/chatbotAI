"use client";
import React, { useEffect, useRef, useState } from "react";
import Image from "next/image";
import MessageContent from "@/app/_components/MessageContent/MessageContent";
import RefreshIcon from "../../../../public/svgs/refreshbtn.svg";
import CallIcon from "../../../../public/voiceBot/SVG/call-outgoing.svg";
import CloseIcon from "../../../../public/svgs/close-circle.svg";
import SendIcon from "../../../../public/svgs/send-3.svg";
import "./hero-section-chat-popup.scss";
import { getDate } from "@/app/_helpers/client/getTime";
import { message } from "antd";
import { ResponseStream } from "@/app/_helpers/client/ResponseStream";
import { functionCallHandler } from "@/app/_helpers/client/functionCallHandler";
import VapiAssistantCall from "./VapiCall/VapiAssistantCall";
import JessicaImg from "../../../../public/sections-images/header-background/jessica.png";
import DavidImg from "../../../../public/sections-images/header-background/david.png";
import JacobImg from "../../../../public/sections-images/digital-worker/1.png";
import AlinaImg from "../../../../public/sections-images/digital-worker/2.png";
import ZaraImg from "../../../../public/sections-images/digital-worker/3.png";

function HeroSectionChatPopup({ onClose, agent, torriAssistantId }: any) {
  const [messages, setMessages]: any = useState([]);
  const [userMessage, setUserMessage] = useState("");
  /// chat base response
  const [response, setResponse] = useState("");
  const [loading, setLoading] = useState(false);
  const [messagesTime, setMessagesTime]: any = useState([]);
  const [sessionStartDate, setSessionStartDate]: any = useState();
  const [threadId, setThreadId] = useState<string | undefined>();
  // Responses API: tracks the last response ID for conversation chaining
  const previousResponseId = useRef<string | null>(null);
  const chatWindowRef: any = useRef(null);
  const inputRef: any = useRef(null);
  const messageLimit = process.env.NEXT_PUBLIC_MESSAGE_LIMIT;
  const [firstMsgSent, setFirstMsgSent] = useState(false);

  const createThread = async () => {
    const res = await fetch(`/api/assistants/threads`, {
      method: "POST",
    });
    const data = await res.json();
    setThreadId(data.threadId);
  };

  /// handle the user message stream (Responses API)
  const handleReadableStream = (body: ReadableStream<Uint8Array>) => {
    const stream = new ResponseStream(body);

    stream.on("textCreated", handleTextCreated);
    stream.on("textDelta", handleTextDelta);
    stream.on("requiresAction", ({ responseId, toolCalls }) => {
      // Keep loading spinner visible while tools execute and response comes back
      handleRequiresAction(responseId, toolCalls);
    });
    stream.on("completed", () => {
      setMessagesTime((prev: any) => [...prev]);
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

    const collectedImageUrls: string[] = [];
    // Execute all tool calls in parallel
    const toolCallOutputs = await Promise.all(
      toolCalls.map(async (toolCall: any) => {
        const result = await functionCallHandler(
          // Normalise shape so functionCallHandler still works
          { type: "function" as const, id: toolCall.id, function: { name: toolCall.name, arguments: toolCall.arguments } },
          torriAssistantId,
          "",
          messages,
          false
        );
        let parsed: any = result;
        if (typeof result === "string") {
          try {
            parsed = JSON.parse(result);
          } catch {
            /* ignore */
          }
        }
        if (parsed?.data && Array.isArray(parsed.data)) {
          for (const item of parsed.data) {
            const imgFromMeta = String(item.image_path || "").trim();
            const imgFromHtml = String(item.content || "").match(
              /<img\s+src=([^\s>]+)/i
            );
            const imgUrl =
              imgFromMeta || (imgFromHtml?.[1] || "").replace(/["']/g, "");
            if (imgUrl && /^https?:\/\//i.test(imgUrl)) {
              collectedImageUrls.push(imgUrl);
            }
          }
          return {
            output: parsed.data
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

    submitActionResult(responseId, toolCallOutputs, collectedImageUrls);
  };

  const submitActionResult = async (
    responseId: string,
    toolCallOutputs: any,
    imageUrls: string[] = []
  ) => {
    const res: any = await fetch(
      `/api/assistants/threads/${threadId}/actions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assistantId: torriAssistantId,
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
  /// append the message
  const appendMessage = (role: string, text: string) => {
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
      },
    ]);
  };

  const appendToLastMessage = (text: string) => {
    setMessages((prevMessages: [{ role: string; content: string }]) => {
      const lastMessage = prevMessages[prevMessages.length - 1];
      const updatedLastMessage = {
        ...lastMessage,
        content: lastMessage.content + text,
      };
      return [...prevMessages.slice(0, -1), updatedLastMessage];
    });
    0;

    /// setting the response time when completed
    setMessagesTime((prev: any) => {
      const lastMessage = prev[prev.length - 1];
      const updatedLastMessage = {
        ...lastMessage,
        content: lastMessage.content + text,
      };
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
  const sendMessage = async (text: string) => {
    const res: any = await fetch(
      `/api/assistants/threads/${threadId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content: text,
          assistantId: torriAssistantId,
        }),
      }
    );
    handleReadableStream(res.body);
  };

  /// refresh the chat window
  const refreshChat = () => {
    createThread();
    previousResponseId.current = null;
    setMessages([]);
    setMessagesTime([]);

    setSessionStartDate(getDate());
  };

  /// get the chatbase response
  async function getReply(event: any) {
    if (event.key === "Enter" || event === "click") {
      if (userMessage.trim() == "") {
        message.error("Please enter the message");
        return;
      }
      // Get the message count from localStorage
      let messageCount = parseInt(
        localStorage.getItem("messageCount") || "0",
        10
      );
      if (Number(messageCount) >= Number(messageLimit)) {
        message.error("Message limit reached. Upgrade to continue.");
        return;
      }

      setLoading(true);
      const tempUserMessageTime = getDate();
      /// clear the response
      setUserMessage("");
      /// set the user query
      setMessages((prev: any) => [
        ...prev,
        { role: "user", content: userMessage },
      ]);
      setMessagesTime((prev: any) => [
        ...prev,
        {
          role: "user",
          content: userMessage,
          messageTime: tempUserMessageTime,
        },
      ]);

      try {
        await sendMessage(userMessage);

        // Increment and store the new count in localStorage
        localStorage.setItem("messageCount", (messageCount + 1).toString());
      } catch (e: any) {
        console.log(
          "Error while getting completion from custom chatbot",
          e,
          e.message
        );
        setLoading(false);
      }
    }
    // }
  }

  const handleClose = () => {
    refreshChat();
    onClose();
  };

  useEffect(() => {
    if (chatWindowRef.current) {
      // Scroll to the bottom of the chat window
      setTimeout(() => {
        chatWindowRef.current?.scrollTo(0, chatWindowRef.current.scrollHeight);
      }, 50);
    }
  }, [response, messages, loading]);

  useEffect(() => {
    const createNewThread = async () => {
      try {
        await createThread();
        inputRef.current.focus();
      } catch (error) {
        console.log("Error while creating new thread", error);
      }
    };
    createNewThread();
  }, []);

  useEffect(() => {
    const handleFirstMessage = async () => {
      const jessicaMsg =
        "Hello, I am Jessica. Torri's customer service agent. How can I help you?";
      const davidMsg =
        "Hello, I am David. Torri's sales agent. How can I help you?";
      const jacobMsg =
        "Hello, I am Jacob. A Research assistant. How can I help you today?";
      const alinaMsg =
        "Hello, I am Alina. An ecommerce advisor. How may I help you?";
      const zaraMsg =
        "Hello, I am Zara. Your HR assistant. How can I help you today?";

      console.log("agent", agent);

      let firstMessage =
        agent === "jessica"
          ? jessicaMsg
          : agent === "david"
          ? davidMsg
          : agent === "jacob"
          ? jacobMsg
          : agent === "alina"
          ? alinaMsg
          : zaraMsg;

      if (!firstMsgSent) {
        // setLoading(true);
        const tempUserMessageTime = getDate();

        setMessages((prev: any) => [
          ...prev,
          { role: "assistant", content: firstMessage },
        ]);
        setMessagesTime((prev: any) => [
          ...prev,
          {
            role: "assistant",
            content: firstMessage,
            messageTime: tempUserMessageTime,
          },
        ]);
        setFirstMsgSent(true);

        // try {
        //   await sendMessage(firstMessage);
        // } catch (e: any) {
        //   console.log(
        //     "Error while getting completion from custom chatbot",
        //     e,
        //     e.message
        //   );
        // }
      }
    };

    if (agent) {
      handleFirstMessage();
    }
  }, [agent]);

  return (
    <div className={"chatPopup"}>
      {/* <div className={"chatHeader"}>
        <div>
          <button onClick={() => handleClose()} className={"closeButton"}>
            <Image src={CloseIcon} alt="Close" />
          </button>
        </div>

        <div className="headerRight">
          <button className={"refreshButton"} onClick={refreshChat}>
            <Image src={RefreshIcon} alt="Refresh" />
          </button>
          <VapiAssistantCall setMessages={setMessages} setMessagesTime={setMessagesTime} timeoutSeconds={10} 
          />
        </div>
      </div> */}

      <div className={"conversation-container "} ref={chatWindowRef}>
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
                        : "0",

                    position:
                      messagesTime[index]?.messageType === "initial"
                        ? "unset"
                        : "relative",
                  }}
                >
                  <MessageContent
                    className="assistant-message"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                    }}
                    content={message.content}
                  />
                  {/* {messagesTime[index]?.messageType !== "initial" && (
                    <div className="time">
                      {messagesTime[index]?.messageTime}
                    </div>
                  )} */}
                  <Image
                    src={
                      agent === "jessica"
                        ? JessicaImg
                        : agent === "david"
                        ? DavidImg
                        : agent === "jacob"
                        ? JacobImg
                        : agent === "alina"
                        ? AlinaImg
                        : ZaraImg
                    }
                    alt="user"
                    className="user-icon"
                  />
                </div>
              </React.Fragment>
            );
          else
            return (
              <div className="user-message-container">
                <div
                  className="user-message"
                  key={index}
                  // style={{
                  //   backgroundColor: botSettings?.userMessageColor
                  //     ? botSettings?.userMessageColor
                  //     : userMessageColor,
                  // }}
                >
                  {message.content}
                </div>
                {/* <div className="time">{messagesTime[index]?.messageTime}</div> */}
              </div>
            );
        })}
        {response && (
          <div className="assistant-message-container">
            <MessageContent
              className="assistant-message"
              style={{
                display: "flex",
                flexDirection: "column",
                backgroundColor: "#353945",
                color: "#FCFCFD",
              }}
              content={response}
              isStreaming
            />
          </div>
        )}
        {loading && response.length == 0 && (
          <div className="assistant-message-container">
            <div className="assistant-message">
              <div className="typing-indicator">
                <div className="dot"></div>
                <div className="dot"></div>
                <div className="dot"></div>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className={"chatFooter"}>
        <input
          ref={inputRef}
          type="text"
          placeholder="Enter your message"
          value={userMessage}
          onChange={(e) => setUserMessage(e.target.value)}
          onKeyDown={getReply}
        />
        <button onClick={() => getReply("click")}>
          <Image src={SendIcon} alt="Send" />
        </button>
      </div>
    </div>
  );
}

export default HeroSectionChatPopup;
