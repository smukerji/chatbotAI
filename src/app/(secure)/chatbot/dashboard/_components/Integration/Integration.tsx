import { parseChatbotParam } from "@/app/_helpers/client/chatbotParam";
import React, { useContext, useEffect, useState } from "react";
import "./integration.scss";
import Image from "next/image";
import whatsAppIcon from "../../../../../../../public/svgs/whatsapp-icon.svg";
import telegramIcon from "../../../../../../../public/telegram.svg";
import slackIcon from "../../../../../../../public/Slack_icon_2019.svg";
import WhatsappModal from "../Modal/WhatsappModal";
import WhatsappQRModal from "../Modal/WhatsappQRModal";
import WhatsAppConnect from "./WhatsAppConnect";
import { useCookies } from "react-cookie";
import { Spin, message } from "antd";
import { useRouter, useSearchParams } from "next/navigation";
import SlackModal from "../Modal/SlackModal";
import TelegramModal from "../Modal/TelegramModal";
import CustomModal from "../CustomModal/CustomModal";
import { CreateBotContext } from "../../../../../_helpers/client/Context/CreateBotContext";

type CardState = "on" | "off" | "plan" | "loading";
const STATE_LABEL: Record<CardState, string> = {
  on: "Connected",
  off: "Not connected",
  plan: "Needs a plan",
  loading: "Checking…",
};

function IntegrationCard({
  tile,
  name,
  desc,
  state,
  cta,
  onCta,
  onGuide,
}: {
  tile: React.ReactNode;
  name: string;
  desc: string;
  state: CardState;
  cta: string;
  onCta: () => void;
  onGuide?: () => void;
}) {
  return (
    <div className={`iv2-card is-${state}`}>
      <div className="iv2-card__top">
        {tile}
        <span className={`iv2-chip iv2-chip--${state}`}>
          {state === "loading" ? <Spin size="small" /> : null} {STATE_LABEL[state]}
        </span>
      </div>
      <div>
        <div className="iv2-card__name">{name}</div>
        <div className="iv2-card__desc">{desc}</div>
      </div>
      <div className="iv2-card__foot">
        <button className={`iv2-btn iv2-btn--${state}`} onClick={onCta} disabled={state === "loading"}>
          {cta}
        </button>
        {onGuide ? (
          <button className="iv2-guide" onClick={onGuide}>
            How it works
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Integration({ isPlanNotification, setIsPlanNotification }: any) {
  //This state if for telegram modal open close
  const [isTelegramModalOpen, setIsTelegramModalOpen] =
    useState<boolean>(false);

  const [isWhatsAppModalOpen, setIsWhatsAppModalOpen] =
    useState<boolean>(false);
  const [isWhatappVerified, setIsWhatsAppVerified] = useState<boolean>(false);
  const [whatsappConnectbtn, setWhatsappConnectbtn] = useState<boolean>(false);
  const [onEditClicked, setOnEditClicked] = useState<boolean>(false);

  // WhatsApp QR / Personal states
  const [isWhatsAppQRModalOpen, setIsWhatsAppQRModalOpen] = useState<boolean>(false);
  const [isWhatsAppQRConnected, setIsWhatsAppQRConnected] = useState<boolean>(false);
  const [whatsAppQRPhone, setWhatsAppQRPhone] = useState<string>("");
  const [whatsAppQRLoader, setWhatsAppQRLoader] = useState<boolean>(false);

  const [isSlackModalOpen, setIsSlackModalOpen] = useState<boolean>(false);
  const [isSlackConnected, setIsSlackConnected] = useState<boolean>(false);
  const [loader, setLoader] = useState<boolean>(false);
  const [telegramLoader, setTelegramLoader] = useState<boolean>(false);
  const [isTelegramEdit, setIsTelegramEdit] = useState<boolean>(false);
  const [isTelegramVerified, setIsTelegramVerified] = useState<boolean>(false);

  //This state is for checking if telegram is connected
  const [isTelegramConnected, setIsTelegramConnected] =
    useState<boolean>(false);
  const botContext: any = useContext(CreateBotContext);
  const [calendarConnected, setCalendarConnected] = useState<boolean | null>(null);
  const params: any = useSearchParams();

  const chatbot = (parseChatbotParam(params.get("chatbot")) ?? { id: "" });
  const userId = useCookies(["userId"]);
  const router = useRouter();

  const openWhatsAppModal = () => {
    setIsWhatsAppModalOpen(true);
  };

  const closeWhatsAppModal = () => {
    setIsWhatsAppModalOpen(false);
  };

  const checkWhatsappAvailability = async () => {
    setLoader(true);
    try {
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard/integrationApi/api?userId=${userId[0].userId}`,
        {
          method: "GET",
          cache: "no-cache",
          next: { revalidate: 0 },
        }
      );
      const data = await response.json();
      if (
        data?.isWhatsappVerified === true ||
        data?.isWhatsappVerified === false
      ) {
        setIsWhatsAppVerified(data?.isWhatsappVerified);
      } else {
        message.error("unable to get whatsapp status");
      }
    } catch (error: any) {
      message.error("unable to get whatsapp status");
    }
    setLoader(false);
  };
  //This function will check if telegram is available or not
  const checkTelegramAvailability = async () => {
    setTelegramLoader(true);
    try {
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard/integrationApiTelegram/api?userId=${userId[0].userId}`,
        {
          method: "GET",
          cache: "no-cache",
          next: { revalidate: 0 },
        }
      );
      const data = await response.json();
      if (
        data?.isTelegramVerified === true ||
        data?.isTelegramVerified === false
      ) {
        setIsTelegramVerified(data?.isTelegramVerified);
      } else {
        message.error("unable to get Telegram status");
      }
    } catch (error: any) {
      message.error("unable to get Telegram status");
    }
    setTelegramLoader(false);
  };

  //This function will check where telegram is connected or not
  const fetchTelegramDetails = async () => {
    setTelegramLoader(true);
    try {
      const url = `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard/telegram/telegramData/api?chatbotId=${chatbot.id}`;
      const response = await fetch(url, {
        headers: {
          cache: "no-store",
        },
        method: "GET",
        next: { revalidate: 0 },
      });
      const resp = await response.json();
      if (resp.status === 200) {
        setIsTelegramEdit(true);
        setIsTelegramConnected(true);
      }
    } catch (error) {
      console.log("error", error);
    }
    setTelegramLoader(false);
  };
  // This is for fetching values if present
  const fetchWhatsappDetails = async () => {
    try {
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}/chatbot/dashboard/whatsapp/account?chatBotId=${chatbot.id}`,
        {
          headers: {
            cache: "no-store",
          },
          method: "GET",
          next: { revalidate: 0 },
        }
      );
      const data = await response.json();
      if (data?.phoneBusinessID) {
        setWhatsappConnectbtn(true);
      }
      // console.log('data',data.phoneBusinessID)
    } catch (error) {
      message.error("error getting data");
    }
  };
  //This function is called when edit btn is clicked
  const onEditHandler = () => {
    openWhatsAppModal();
    setOnEditClicked(true);
  };

  // Fetch WhatsApp QR connection status on mount
  const fetchWhatsAppQRStatus = async () => {
    setWhatsAppQRLoader(true);
    try {
      const res = await fetch(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}chatbot/dashboard/whatsapp-qr/session/api?chatbotId=${chatbot.id}&userId=${userId[0].userId}`,
        { method: "GET", cache: "no-cache" }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.status === "connected") {
          setIsWhatsAppQRConnected(true);
          setWhatsAppQRPhone(data.phoneNumber ?? "");
        } else {
          setIsWhatsAppQRConnected(false);
          setWhatsAppQRPhone("");
        }
      }
    } catch (_) {
      // silently fail — QR server may not be running
    }
    setWhatsAppQRLoader(false);
  };

  useEffect(() => {
    checkTelegramAvailability();
    fetchTelegramDetails();
  }, [isTelegramEdit]);

  useEffect(() => {
    if (!chatbot.id) return;
    fetch(`${process.env.NEXT_PUBLIC_WEBSITE_URL}api/integrations/google-calendar/status?chatbotId=${chatbot.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setCalendarConnected(!!d?.connected))
      .catch(() => setCalendarConnected(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatbot.id]);

  useEffect(() => {
    checkWhatsappAvailability();
    fetchWhatsappDetails();
    fetchWhatsAppQRStatus();
  }, []);

  return (
    <div className="integration-container iv2">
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
      {/*------------------------------------------WhatsApp Business (official, Embedded Signup)----------------------*/}
      <WhatsAppConnect chatbotId={chatbot.id} />

      <div className="iv2-head">
        <h2>More channels and tools</h2>
        <span>
          {[true, calendarConnected, whatsappConnectbtn, isWhatsAppQRConnected, isTelegramEdit, isSlackConnected].filter(Boolean).length} connected
        </span>
      </div>

      <section className="iv2-grid" style={{ zIndex: isPlanNotification ? -1 : 0 }}>
        {/* website widget */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--web">WEB</span>}
          name="Website widget"
          desc="Chat bubble or full-page chat on your own site."
          state="on"
          cta="Get the code"
          onCta={() => botContext?.handleChange("editChatbot")("embedSite")}
        />

        {/* google calendar */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--gc">GC</span>}
          name="Google Calendar"
          desc="Let the booking agent check free times and add visits."
          state={calendarConnected === null ? "loading" : calendarConnected ? "on" : "off"}
          cta={calendarConnected ? "Manage" : "Connect"}
          onCta={() => botContext?.handleChange("editChatbot")("bookings")}
        />

        {/* whatsapp api (manual) */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--wa"><Image src={whatsAppIcon} alt="" width={26} height={26} /></span>}
          name="WhatsApp API (manual)"
          desc="Connect a WhatsApp Cloud API number with your own keys."
          state={loader ? "loading" : !isWhatappVerified ? "plan" : whatsappConnectbtn ? "on" : "off"}
          cta={!isWhatappVerified ? "See plans" : whatsappConnectbtn ? "Edit" : "Connect"}
          onCta={() => {
            if (!isWhatappVerified) router.push(`${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing`);
            else if (whatsappConnectbtn) onEditHandler();
            else openWhatsAppModal();
          }}
          onGuide={() => router.push(`dashboard/integration-guide?guide=whatsapp`)}
        />

        {/* whatsapp qr */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--qr">QR</span>}
          name="WhatsApp (QR)"
          desc={isWhatsAppQRConnected && whatsAppQRPhone ? `Connected to ${whatsAppQRPhone}.` : "Use a personal WhatsApp by scanning a QR code."}
          state={whatsAppQRLoader ? "loading" : isWhatsAppQRConnected ? "on" : "off"}
          cta={isWhatsAppQRConnected ? "Manage" : "Scan QR"}
          onCta={() => setIsWhatsAppQRModalOpen(true)}
        />

        {/* telegram */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--tg"><Image src={telegramIcon} alt="" width={26} height={26} /></span>}
          name="Telegram"
          desc="Answer customers on Telegram with your own bot."
          state={telegramLoader ? "loading" : !isTelegramVerified ? "plan" : isTelegramEdit ? "on" : "off"}
          cta={!isTelegramVerified ? "See plans" : isTelegramEdit ? "Edit" : "Connect"}
          onCta={() => {
            if (!isTelegramVerified) router.push(`${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing`);
            else setIsTelegramModalOpen(true);
          }}
          onGuide={() => router.push(`dashboard/integration-guide?guide=telegram`)}
        />

        {/* slack */}
        <IntegrationCard
          tile={<span className="iv2-tile iv2-tile--sl"><Image src={slackIcon} alt="" width={26} height={26} /></span>}
          name="Slack"
          desc="Answer questions inside your team's Slack."
          state={isSlackConnected ? "on" : "off"}
          cta={isSlackConnected ? "Edit" : "Connect"}
          onCta={() => setIsSlackModalOpen(true)}
          onGuide={() => router.push(`dashboard/integration-guide?guide=slack`)}
        />
      </section>

      {/* </div> */}

      {/* <div className="how-to-integrate">
        <p
          className="integrate-text"
          onClick={() => router.push(`dashboard/integration-guide`)}
        >
          How to integrate my Chatbot?
        </p>
      </div> */}

      {/* Whatsapp Modal */}
      <WhatsappModal
        isOpen={isWhatsAppModalOpen}
        onClose={closeWhatsAppModal}
        onEditClicked={onEditClicked}
        setOnEditClicked={setOnEditClicked}
        setWhatsappConnectbtn={setWhatsappConnectbtn}
      />

      {/* WhatsApp QR / Personal Modal */}
      {isWhatsAppQRModalOpen && (
        <WhatsappQRModal
          isOpen={isWhatsAppQRModalOpen}
          onClose={() => setIsWhatsAppQRModalOpen(false)}
          onConnected={(phone) => {
            setIsWhatsAppQRConnected(true);
            setWhatsAppQRPhone(phone);
          }}
          onDisconnected={() => {
            setIsWhatsAppQRConnected(false);
            setWhatsAppQRPhone("");
          }}
        />
      )}
      {/* ----------Telegram modal */}
      {isTelegramModalOpen && (
        <TelegramModal
          setIsTelegramModalOpen={setIsTelegramModalOpen}
          isTelegramEdit={isTelegramEdit}
          setIsTelegramEdit={setIsTelegramEdit}
          setIsTelegramConnected={setIsTelegramConnected}
        />
      )}

      {/* Slack Modal */}
      <SlackModal
        isSlackModalOpen={isSlackModalOpen}
        setIsSlackModalOpen={setIsSlackModalOpen}
        userId={userId[0].userId}
        chatbotId={chatbot.id}
        setIsSlackConnected={setIsSlackConnected}
        isSlackConnected={isSlackConnected}
      />
    </div>
  );
}

export default Integration;
