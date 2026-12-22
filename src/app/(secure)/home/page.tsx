"use client";
import React, { useContext, useEffect, useState } from "react";
import Image from "next/image";
import Icon from "../../_components/Icon/Icon";
import DocumentIcon from "../../../assets/svg/DocumentIcon";
import arrowIcon from "../../../../public/svgs/Feather Icon.svg";
import "./app.scss";
import "./sources-v2.scss";
import TextIcon from "../../../assets/svg/TextIcon";
import QAIcon from "../../../assets/svg/QAIcon";
import WebsiteIcon from "../../../assets/svg/WebsiteIcon";
import SpreadSheetIcon from "../../../assets/svg/SpreadSheetIcon";
import { CreateBotContext } from "../../_helpers/client/Context/CreateBotContext";
import SourceUpload from "../../_components/Source-Upload/SourceUpload";
import Text from "../../_components/Text/Text";
import QA from "../../_components/QA/QA";
import Website from "../../_components/Website/Website";
import KnowledgeGraphPanel from "../../_components/Knowledge-Graph/KnowledgeGraphPanel";
import { useSession } from "next-auth/react";
import { Spin, message } from "antd";
import { LoadingOutlined } from "@ant-design/icons";
import { useCookies } from "react-cookie";
import { redirect, useRouter } from "next/navigation";
import { UserDetailsContext } from "../../_helpers/client/Context/UserDetailsContext";
import { formatNumber } from "../../_helpers/client/formatNumber";
import { isCrawlLimitExceeded } from "../../_helpers/crawlLimit";
import LoaderModal from "../chatbot/dashboard/_components/Modal/LoaderModal";
import CustomModal from "../chatbot/dashboard/_components/CustomModal/CustomModal";
import { CreateAssistantFlowContext } from "@/app/_helpers/client/Context/CreateAssistantFlowContext";
const crypto = require("crypto");

function Home({
  updateChatbot = false,
  qaData,
  textData,
  fileData,
  crawlingData,
  chatbotId,
  chatbotName,
  isPlanNotification,
  setIsPlanNotification,
  botType,
  assistantType,
  integrations,
  lastTrained,
}: any) {
  const { status } = useSession();
  const router = useRouter();

  /// loading state for loader component
  const [loadingComponent, setLoadingComponent]: any = useState(false);

  /// loading icon
  const antIcon = (
    <LoadingOutlined style={{ fontSize: 24, color: "black" }} spin />
  );

  const [cookies, setCookie] = useCookies(["userId"]);
  const [messageApi, contextHolder] = message.useMessage();
  const [isResponseOk, setIsResponseOk] = useState(false);

  const botContext: any = useContext(CreateBotContext);
  const botDetails = botContext?.createBotInfo;

  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  /// get the context data
  const createAssistantFlowContext: any = useContext(
    CreateAssistantFlowContext
  );
  const createAssistantFlowContextDetails =
    createAssistantFlowContext.createAssistantFlowInfo;

  /// check if chatbot is being updated
  const isUpdateChatbot = botDetails?.isUpdateChatbot;
  /// get the total char count
  const totalCharCount = botDetails?.totalCharCount;
  /// get the total files char count
  const filesCharCount = botDetails?.filesCharCount;
  /// get the total text char count
  const textCharCount = botDetails?.textCharCount;
  /// get the total qa char count and qa count
  const qaCharCount = botDetails?.qaCharCount;
  const qaCount = botDetails?.qaCount;
  /// get the total website char count
  const websiteCharCount = botDetails?.websiteCharCount;

  /// get default file to preview if any
  const defaultFileList = botDetails?.defaultFileList;
  /// check for any ongoing process
  const isLoading = botDetails?.isLoading;

  /// check which source is active
  const activeSource = botDetails?.activeSource;

  /// get new file list
  const newFileList = botDetails?.newFileList;
  /// get delete file list
  const deleteFileList = botDetails?.deleteFileList;
  const crawledList = botDetails?.crawledList;

  /// creating the hash of initial text to compare it later with current text hash
  const initialTextData = textData?.text ? textData.text : "";

  const initialTextHash = crypto
    .createHash("sha1")
    .update(initialTextData)
    .digest("hex");

  /// creating the hash of initial Q&A to compare it later with current Q&A hash
  const initialQAData = qaData?.qaList ? qaData.qaList : [];
  const initialQAHash = crypto
    .createHash("sha1")
    .update(JSON.stringify(initialQAData))
    .digest("hex");
  /// creating the hash of latest QA
  const currentQAHash = crypto
    .createHash("sha1")
    .update(JSON.stringify(botDetails?.qaList))
    .digest("hex");

  /// creating the hash of initial website data to compare it later with current website hash

  const initialCrawlData =
    crawlingData != undefined &&
    crawlingData?.crawledData != undefined &&
    crawlingData?.crawledData.length > 0
      ? crawlingData?.crawledData[0]
      : [];
  const initialCrawlDataHash = initialCrawlData?.length;

  /// total characters count
  const tempQaCharCount = qaData ? qaData.qaCharCount : 0;
  const tempTextCharCount = textData ? textData.textLength : 0;
  const tempFileTextCount = fileData ? fileData.fileTextLength : 0;
  const tempCrawlDataCount = crawlingData ? crawlingData?.crawledDataLength : 0;

  /// creating the hash of latest text
  const text = botDetails?.text;
  const currentTextHash = crypto.createHash("sha1").update(text).digest("hex");

  // useEffect(() => {
  //   const fetchData = async () => {
  //     /// get the user and plan details
  //     const userDetailsresponse = await fetch(
  //       `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/account/user/details?userId=${cookies?.userId}`,
  //       {
  //         method: "GET",
  //         next: { revalidate: 0 },
  //       }
  //     );
  //     const userDetails = await userDetailsresponse.json();
  //     botContext.handleChange("plan")(userDetails?.plan);
  //   };

  //   fetchData();
  // }, []);

  useEffect(() => {
    /// set chatbot name
    // Accessing search parameters using window.location.search to get chatbotname
    const searchParams = new URLSearchParams(window.location.search);
    const paramValue = searchParams.get("chatbotName");

    /// return the use to chatbot screen if chatbot name is empty
    if ((paramValue == "" || !paramValue) && !chatbotName) {
      alert(`Chatbot name is missing. Please try again ${chatbotName}`);
      router.push("/chatbot");
      return;
    }

    if (botDetails?.chatbotName == "")
      botContext.handleChange("chatbotName")(paramValue);

    // /// total characters count
    // botContext.handleChange("totalCharCount")(
    //   tempQaCharCount +
    //     tempTextCharCount +
    //     tempFileTextCount +
    //     tempCrawlDataCount
    // );

    /// text cahracter count and text
    botContext.handleChange("textCharCount")(tempTextCharCount);
    botContext.handleChange("text")(initialTextData);

    /// file sources
    botContext.handleChange("defaultFileList")(
      fileData ? fileData.defaultFileList : []
    );
    /// file cahracter count
    botContext.handleChange("filesCharCount")(tempFileTextCount);

    /// set the isUpdatechatbot to true if chatbot is getting retrained
    botContext.handleChange("isUpdateChatbot")(updateChatbot);

    /// QA cahracter count
    botContext.handleChange("qaCount")(qaData ? qaData.qaCount : 0);
    botContext.handleChange("qaCharCount")(tempQaCharCount);
    /// QA state array
    botContext.handleChange("qaList")(initialQAData);

    /// crawledLinks count
    botContext.handleChange("crawledList")(initialCrawlData);
    botContext.handleChange("websiteCharCount")(tempCrawlDataCount);
  }, [
    updateChatbot,
    qaData,
    textData,
    fileData,
    crawlingData,
    chatbotId,
    chatbotName,
  ]);

  /// creating custom chatbot
  async function createCustomBot() {
    /// check if user is able to create the bot
    const canCreate =
      userDetails?.noOfChatbotsUserCreated + 1 <=
      userDetails?.plan?.numberOfChatbot;

    if (!canCreate && !updateChatbot) {
      message.error(
        `Sorry you cannot create the chatbot. Please upgrade your plan.`
      );
      botContext?.handleChange("isLoading")(false);
      return;
    }

    /// check if the crawling links are as per user plan
    if (
      isCrawlLimitExceeded(
        crawledList?.length ?? 0,
        userDetails?.plan?.websiteCrawlingLimit
      )
    ) {
      message.warning(
        `Oops! You have reached the crawling limit of your plan. Please delete few links or upgrade the plan.`
      );
      botContext?.handleChange("isLoading")(false);
      return;
    }

    /// if the training data limit is exceeded  then show error message
    if (totalCharCount > userDetails?.plan?.trainingDataLimit) {
      message.warning(
        "Oops! You have reached the data limit of your plan. Please upgrade to train more data."
      );
      botContext?.handleChange("isLoading")(false);
      return;
    }

    // if (
    //   qaCount === 0 &&
    //   textCharCount === 0 &&
    //   defaultFileList.length === 0 &&
    //   crawledList.length === 0
    // ) {
    //   message.warning("Please add some content to create the bot").then(() => {
    //     botContext?.handleChange("isLoading")(false);
    //   });
    //   return;
    // }
    // if (totalCharCount < 100) {
    //   message
    //     .warning("Minimum of 100 characters required to create the bot")
    //     .then(() => {
    //       botContext?.handleChange("isLoading")(false);
    //     });
    //   return;
    // }
    for await (const item of botDetails?.qaList) {
      if (item.question.length < 10 || item.answer.length < 20) {
        message
          .warning(
            "Question/Answer length too short in Q&A section. Min length : q = 10, a = 20"
          )
          .then(() => {
            botContext?.handleChange("isLoading")(false);
          });
        return;
      }
    }
    /// send the data
    try {
      // messageApi.open({
      //   type: "info",
      //   content: "Please wait while your chatbot is getting trained",
      // });
      const formData = new FormData();

      // Append the QA data including images to the formData object
      for (const [index, qa] of botDetails?.qaList.entries()) {
        // formData.append(`qaList[${index}].question`, qa.question);
        // formData.append(`qaList[${index}].answer`, qa.answer);
        if (qa.image && typeof qa.image != "string") {
          formData.append(`qaList[${index}].image`, qa.image);
        }
      }

      // Append other data to the formData object
      formData.append("updateChatbot", updateChatbot);
      formData.append(
        "isTextUpdated",
        initialTextHash === currentTextHash ? "false" : "true"
      );
      formData.append("chatbotId", chatbotId);
      formData.append("defaultFileList", JSON.stringify(defaultFileList));
      formData.append("deleteFileList", JSON.stringify(deleteFileList));
      formData.append("deleteQAList", JSON.stringify(botDetails?.deleteQaList));
      formData.append("crawledList", JSON.stringify(crawledList));
      formData.append("numberOfCharacterTrained", totalCharCount);
      formData.append(
        "deleteCrawlList",
        JSON.stringify(botDetails?.deleteCrawlList)
      );
      //// default chatbot set

      formData.append("userId", cookies.userId);
      formData.append("qaList", JSON.stringify(botDetails?.qaList));
      formData.append("text", text);
      formData.append("chatbotText", chatbotName || botDetails?.chatbotName);
      formData.append("assistantType", assistantType);
      formData.append("botType", botType);

      if (!updateChatbot) {
        formData.append("integrations", JSON.stringify(integrations));
      }

      // botContext?.handleChange("isLoading")(true);
      setLoadingComponent(true);

      const response = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/store-v2`,
        {
          headers: {
            cache: "no-store",
          },
          method: "POST",
          body: formData,
          next: { revalidate: 0 },
        }
      );

      if (!response.ok) {
        const errorMessage = await response?.text();
        messageApi
          .open({
            type: "warning",
            // content:
            // "Something went wrong while creating custom bot. Please refresh the page and try again!",
            // content: errorMessage,
            content:
              "Something went wrong. Please refresh the page and try again! ",
          })
          .then(() => {
            // botContext?.handleChange("isLoading")(false);
            setLoadingComponent(false);
          });
        return;
      }

      if (response.status == 200) {
        setIsResponseOk(true);
        // message.success(await response.text()).then(() => {
        //   // window.location.href = `${process.env.NEXT_PUBLIC_WEBSITE_URL}/chatbot`;
        // });
      } else if (response.status == 201) {
        message.success(await response.text()).then(() => {
          window.location.href = `${
            process.env.NEXT_PUBLIC_WEBSITE_URL
          }chatbot/dashboard?${encodeURIComponent(
            "chatbot"
          )}=${encodeURIComponent(
            JSON.stringify({
              id: chatbotId,
              name: chatbotName ? chatbotName : botDetails?.chatbotName,
              botType: botType,
              assistantType: assistantType,
            })
          )}`;
        });
      } else {
        message.error(await response.text()).then(() => {
          window.location.href = `${
            process.env.NEXT_PUBLIC_WEBSITE_URL
          }chatbot/dashboard?${encodeURIComponent(
            "chatbot"
          )}=${encodeURIComponent(
            JSON.stringify({
              id: chatbotId,
              name: chatbotName ? chatbotName : botDetails?.chatbotName,
              botType: botType,
              assistantType: assistantType,
            })
          )}`;
        });
      }
    } catch (e: any) {
      message.error(e.message);
    } finally {
      // botContext?.handleChange("isLoading")(false);
      setLoadingComponent(false);
    }
  }

  const trainDisabled = Boolean(isLoading == true
                  ? true
                  : isUpdateChatbot == "true" &&
                    currentTextHash === initialTextHash
                  ? deleteFileList.length + newFileList.length
                    ? false
                    : initialQAHash === currentQAHash
                    ? botDetails?.deleteCrawlList.length > 0
                      ? false
                      : initialCrawlDataHash != crawledList?.length
                      ? false
                      : true
                    : false
                  : createAssistantFlowContextDetails?.industryExpertType
                      ?.abbreviation === "shopify" &&
                    !createAssistantFlowContextDetails?.integrationSecretVerified
                  ? true
                  : false);

  const switchSource = (k: string) => {
    if (k !== "website" && botDetails?.activeSource === "website" && botDetails?.isLoading) {
      message.warning("Website reading is in progress. Wait for it to finish first.");
      return;
    }
    if (k === "graph") botContext?.handleChange("kgFile")("");
    botContext?.handleChange("activeSource")(k);
  };

  // Knowledge graph: only shown when the server has it switched on and this is an existing assistant.
  const [kgSummary, setKgSummary] = useState<{ total: number; files: { filename: string; links: number }[] } | null>(null);
  useEffect(() => {
    if (!updateChatbot || !chatbotId) return;
    let live = true;
    fetch(`/api/knowledge-graph?chatbotId=${encodeURIComponent(chatbotId)}&view=summary`)
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        if (!live) return;
        const on = s?.enabled ? { total: s.total ?? 0, files: s.files ?? [] } : null;
        setKgSummary(on);
        botContext?.handleChange("kgFiles")(on ? Object.fromEntries(on.files.map((f: any) => [f.filename, f.links])) : {});
      })
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updateChatbot, chatbotId, lastTrained]);

  const fileCount = defaultFileList?.length || 0;
  const linkCount = crawledList?.length || 0;
  const sourceKinds = [
    { k: "document", tag: "DOC", label: "Documents", sub: fileCount ? `${fileCount} file${fileCount === 1 ? "" : "s"}` : "PDF, Word, sheets", tone: "blue" },
    { k: "text", tag: "TXT", label: "Text", sub: textCharCount > 0 ? `${formatNumber(textCharCount)} characters` : "Paste notes", tone: "violet" },
    { k: "qa", tag: "Q&A", label: "Q&A", sub: qaCount > 0 ? `${qaCount} answer${qaCount === 1 ? "" : "s"}` : "Exact answers", tone: "peach" },
    { k: "website", tag: "WWW", label: "Website", sub: linkCount ? `${linkCount} page${linkCount === 1 ? "" : "s"}` : "Read your pages", tone: "mint" },
    ...(kgSummary
      ? [{ k: "graph", tag: "KG", label: "Knowledge graph", sub: kgSummary.total ? `${formatNumber(kgSummary.total)} links` : "Built from your files", tone: "graph" }]
      : []),
  ];
  const charLimit = Number(userDetails?.plan?.trainingDataLimit) || 0;
  const usedPct = charLimit ? Math.min(100, (totalCharCount / charLimit) * 100) : 0;
  const lastTrainedText = (() => {
    if (!lastTrained) return null;
    const d = new Date(lastTrained);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  })();

  if (status === "loading") {
    return (
      <center>
        <Spin indicator={antIcon} />
      </center>
    );
  } else if (status === "authenticated" || cookies?.userId) {
    return (
      <div className={updateChatbot ? "create-chatbot-container is-v2" : "create-chatbot-container"}>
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
        {(loadingComponent == true || isResponseOk) && (
          <LoaderModal
            isResponseOk={isResponseOk}
            setIsResponseOk={setIsResponseOk}
          />
        )}
        {contextHolder}
        {updateChatbot ? (
          <section className={`sv2-kinds${kgSummary ? " sv2-kinds--5" : ""}`} aria-label="Source types">
            {sourceKinds.map((k) => (
              <button
                key={k.k}
                className={`sv2-kind sv2-kind--${k.tone}${activeSource === k.k ? " is-on" : ""}`}
                onClick={() => switchSource(k.k)}
                aria-pressed={activeSource === k.k}
              >
                <span className="sv2-kind__tag">{k.tag}</span>
                <span>
                  <span className="sv2-kind__label">{k.label}</span>
                  <span className="sv2-kind__sub">{k.sub}</span>
                </span>
              </button>
            ))}
          </section>
        ) : null}
        {/*------------------------------------------top-section----------------------------------------------*/}
        {!updateChatbot && (
        <div className="top">
          {/*------------------------------------------header----------------------------------------------*/}
          <div className="sources-header">
            <div className="title">
              <Image
                src={arrowIcon}
                alt="arrow-icon"
                style={{ transform: "rotate(180deg)", cursor: "pointer" }}
                onClick={() => {
                  window.history.back();
                }}
              />
              <h1>{botDetails?.chatbotName}</h1>
            </div>

            <p>Add your data sources to train your chatbot</p>

            {/*------------------------------------------options-container----------------------------------------------*/}
            <ul className="options-container">
              <li
                className={`${activeSource === "document" ? "active" : ""}`}
                value={"document"}
                onClick={() => {
                  if (
                    botDetails?.activeSource === "website" &&
                    botDetails?.isLoading
                  ) {
                    alert("Crawling in progress. Cannot interrupt");
                    return;
                  }
                  botContext?.handleChange("activeSource")("document");
                }}
              >
                <Icon Icon={DocumentIcon} />
                <h3>Document</h3>
              </li>
              <li
                className={`${activeSource === "text" ? "active" : ""}`}
                value={"text"}
                onClick={() => {
                  if (
                    botDetails?.activeSource === "website" &&
                    botDetails?.isLoading
                  ) {
                    alert("Crawling in progress. Cannot interrupt");
                    return;
                  }
                  botContext?.handleChange("activeSource")("text");
                }}
              >
                <Icon Icon={TextIcon} />
                <h3>Text</h3>
              </li>
              <li
                className={`${activeSource === "qa" ? "active" : ""}`}
                value={"qa"}
                onClick={() => {
                  if (
                    botDetails?.activeSource === "website" &&
                    botDetails?.isLoading
                  ) {
                    alert("Crawling in progress. Cannot interrupt");
                    return;
                  }
                  botContext?.handleChange("activeSource")("qa");
                }}
              >
                <Icon Icon={QAIcon} />
                <h3>Q&A</h3>
              </li>
              <li
                className={`${activeSource === "website" ? "active" : ""}`}
                value={"website"}
                onClick={() =>
                  botContext?.handleChange("activeSource")("website")
                }
              >
                <Icon Icon={WebsiteIcon} />
                <h3>Website</h3>
              </li>
            </ul>
          </div>
        </div>
        )}

        {/*------------------------------------------bottom-section----------------------------------------------*/}
        <div className={`bottom${activeSource === "graph" ? " is-graph" : ""}`}>
          <div className="left">
            {activeSource === "graph" && chatbotId && (
              <KnowledgeGraphPanel chatbotId={chatbotId} initialFile={botDetails?.kgFile || ""} />
            )}
            {activeSource === "document" && (
              <SourceUpload
                totalCharCount={totalCharCount}
                filesCharCount={filesCharCount}
                isPlanNotification={isPlanNotification}
              />
            )}
            {activeSource === "text" && (
              <Text
                totalCharCount={totalCharCount}
                textCharCount={textCharCount}
              />
            )}
            {activeSource === "qa" && (
              <QA
                isUpdateChatbot={isUpdateChatbot}
                totalCharCount={totalCharCount}
                qaCharCount={qaCharCount}
              />
            )}
            {activeSource === "website" && (
              <Website
                websiteCharCount={websiteCharCount}
                totalCharCount={totalCharCount}
                isUpdateChatbot={isUpdateChatbot}
                chatbotId={chatbotId}
                userId={cookies?.userId}
              />
            )}
          </div>
          {updateChatbot ? (
            <aside className="sv2-aside">
              <section className="sv2-card">
                <h2 className="sv2-h">Storage on your plan</h2>
                <div className="sv2-storage">
                  <svg width="84" height="84" viewBox="0 0 84 84" aria-hidden="true">
                    <circle cx="42" cy="42" r="34" fill="none" stroke="#e8edfb" strokeWidth="10" />
                    <circle
                      cx="42"
                      cy="42"
                      r="34"
                      fill="none"
                      stroke={usedPct > 90 ? "#f26b38" : "#1f3fae"}
                      strokeWidth="10"
                      strokeLinecap="round"
                      strokeDasharray={`${Math.max(usedPct, totalCharCount > 0 ? 2 : 0) * 2.136} 213.6`}
                      transform="rotate(-90 42 42)"
                    />
                  </svg>
                  <div>
                    <div className="sv2-big">{formatNumber(totalCharCount || 0)}</div>
                    <div className="sv2-muted">of {charLimit ? formatNumber(charLimit) : "–"} characters</div>
                    {userDetails?.plan?.name ? <div className="sv2-muted sv2-plan">{userDetails.plan.name} plan</div> : null}
                  </div>
                </div>
                <ul className="sv2-breakdown">
                  <li><span>Documents</span><b>{formatNumber(filesCharCount || 0)}</b></li>
                  <li><span>Text</span><b>{formatNumber(textCharCount || 0)}</b></li>
                  <li><span>Q&amp;A</span><b>{formatNumber(qaCharCount || 0)}</b></li>
                  <li><span>Website</span><b>{formatNumber(websiteCharCount || 0)}</b></li>
                </ul>
                {totalCharCount > 0 && totalCharCount < 100 ? (
                  <p className="sv2-warn">Add a bit more. It needs at least 100 characters to learn from.</p>
                ) : null}
              </section>
              <section className="sv2-train">
                <div className="sv2-train__inner">
                  <span className="sv2-pill">
                    <span className={trainDisabled ? "sv2-pill__dot" : "sv2-pill__dot is-pending"} />
                    {isLoading ? "Training…" : trainDisabled ? "Up to date" : "Changes waiting"}
                  </span>
                  <div className="sv2-train__title">
                    {lastTrainedText ? `Last trained ${lastTrainedText}` : "Not trained yet"}
                  </div>
                  <p className="sv2-train__sub">
                    {trainDisabled
                      ? "Add or remove a source, then retrain so the assistant uses it."
                      : "You changed its sources. Retrain so the assistant uses them."}
                  </p>
                  <button className="sv2-train__btn" disabled={trainDisabled} onClick={createCustomBot}>
                    Retrain Assistant
                  </button>
                </div>
              </section>
            </aside>
          ) : (
          <div className="right" style={{ marginTop: "20px" }}>
            <div className="character-count-container">
              {/*------------------------------------------items-character-count----------------------------------------------*/}
              <div className="items-character-count-container">
                {defaultFileList?.length > 0 && (
                  <p>
                    {defaultFileList.length}{" "}
                    {defaultFileList.length > 1 ? "Files" : "File"} (
                    {filesCharCount} detected chars)
                  </p>
                )}
                {/* {(defaultFileList?.length == 1 && (
                <p>
                  {defaultFileList.length} File ({fileTextLength} detected
                  chars)
                </p>
              )) ||
                (defaultFileList?.length > 1 && (
                  <p>
                    {defaultFileList.length} Files ({fileTextLength} detected
                    chars)
                  </p>
                ))}
              {textLength > 0 && defaultFileList.length > 0 && (
                <p className="margin-pipe">|</p>
              )}
              {textLength > 0 && <p>{textLength} text input chars</p>}
              {qaCount > 0 &&
                (defaultFileList.length > 0 || textLength > 0) && (
                  <p className="margin-pipe">|</p>
                )}
              {qaCount > 0 && (
                <p>
                  {qaCount} Q&A ({qaCharCount} chars)
                </p>
              )}
              */}
                {/* {crawledList.length > 0 &&
                  (defaultFileList.length > 0 ||
                    textLength > 0 ||
                    qaCount > 0) && <p className="margin-pipe">|</p>} */}
                {qaCount > 0 && (
                  <p>
                    {qaCount} Q&A ({qaCharCount} detected chars)
                  </p>
                )}
                {textCharCount > 0 && (
                  <p>Text ({textCharCount} detected chars)</p>
                )}

                {crawledList?.length > 0 && (
                  <p>
                    {crawledList.length}{" "}
                    {crawledList.length > 1 ? "Links" : "Link"} (
                    {websiteCharCount} detected chars)
                  </p>
                )}
              </div>

              <hr />

              <div className="total-count-container">
                <p>Total detected characters</p>

                <span>
                  {totalCharCount < 100 && (
                    <span style={{ color: "red" }}>{totalCharCount}</span>
                  )}
                  {totalCharCount >= 100 && <span>{totalCharCount}</span>}
                  <span>
                    /
                    {userDetails?.plan?.trainingDataLimit
                      ? formatNumber(userDetails?.plan?.trainingDataLimit)
                      : 0}{" "}
                    limit
                  </span>
                </span>
              </div>
            </div>

            {/*------------------------------------------chatbot-naming----------------------------------------------*/}
            {/* <div className="name-chatbot-container">
              <h2>Name your Chatbot</h2>
              <input type="text" placeholder="Enter your chatbot name" />
            </div> */}

            <button
              disabled={trainDisabled}
              onClick={createCustomBot}
            >
              {(!updateChatbot && "Create Assistant") || "Retrain Assistant"}
            </button>
          </div>
          )}
        </div>
      </div>
    );
  } else if (status === "unauthenticated") {
    redirect("/account/login");
  } else {
    return <></>;
  }
}

export default Home;
