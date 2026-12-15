"use client";

import React, { useState, useEffect, useDebugValue, useContext } from "react";
import axios from "axios";
import "./billing.scss";
import "./billing-v2.scss";
import Image from "next/image";
import { useCookies } from "react-cookie";
import { useSession } from "next-auth/react";
// import { redirect } from "next/navigation";
import { getDate } from "@/app/_helpers/client/getTime";
import {
  Table,
  Modal,
  message,
  TableProps,
  Button,
  Tabs,
  TabsProps,
} from "antd";
import { redirect, useRouter } from "next/navigation";
import { UserDetailsContext } from "../../../_helpers/client/Context/UserDetailsContext";
import { formatNumber } from "../../../_helpers/client/formatNumber";
import dynamic from "next/dynamic";
import circle from "../../../../../public/svgs/Ellipse 58.svg";
import downArrow from "../../../../../public/svgs/arrow-down-bold-gray.svg";
import ArrowDownBlack from "../../../../../public/svgs/arrow-down-bold.svg";
import AddOnsDetail from "./_components/AddOnsDetail";
import { TableRowSelection } from "antd/es/table/interface";
import { transformDataSource } from "./utils/transformedDataSource";
import PaymentTable from "./_components/PaymentTable";
import CancelPlanModal from "./_components/CancelPlanModal";
import Loader from "../pricing/_components/Loader";
import LimitReachedModal from "../../chatbot/dashboard/_components/Modal/LimitReachedModal";
import VoicebotUsage from "./_components/VoicebotUsage";
import VoicebotPaymentHistory from "./_components/VoicebotPaymentHistory";

function BillingAndUsage() {
  const [cookies, setCookie] = useCookies(["userId"]);
  const { status } = useSession();
  const [date, setDate] = useState<any>();
  const [planDetail, setPlanDetail] = useState<any>();
  const router = useRouter();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [plan, setPlan] = useState<any>();
  const [isPlanNotification, setIsPlanNotification] = useState(false);
  const [user, setUser] = useState<any>(null);
  const [activeTab, setActiveTab] = useState("1");
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  // const [columns, setColumns] = useState([])

  // tabs items
  const items: TabsProps["items"] = [
    {
      key: "1",
      label: "Chatbot",
    },
    {
      key: "2",
      label: "Voicebot",
    },
  ];

  const onChageTab = (key: string) => {
    setActiveTab(key);
  };
  //ANCHOR - API CALL TO CANCEL PLAN FOR NEXT BILLING CYCLE
  const handleOk = async () => {
    const response = await axios.put(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/BillingAndUsage/api/cancel-plan`,
      {
        u_id: cookies.userId,
        x: 2,
      }
    );
    if (response.data.status == true) {
      myFunction();
      message.success(response.data.msg);
    } else {
      message.error(response.data.msg);
    }
    // setDisable(true);
    setIsModalOpen(false);
  };

  const handleCancel = () => {
    setIsModalOpen(false);
  };

  const explorePlan = async () => {
    router.push(`${process.env.NEXT_PUBLIC_WEBSITE_URL}home/pricing`);
  };

  //ANCHOR - API CALL FOR COLLECTING DATA FROM DATABASE
  // FIXME - Handle already canceled plan scenario cause status will be canceled
  const myFunction = async () => {
    try {
      setLoading(true);
      const response = await axios.post(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}home/BillingAndUsage/api`,
        {
          u_id: cookies.userId,
        }
      );

      setPlanDetail(response?.data?.planDetail);
      setPlan(response.data);

      const newDate = new Date(response?.data?.nextRenewal);
      const options: any = { year: "numeric", month: "short", day: "2-digit" };
      const formattedDate: any = newDate.toLocaleDateString("en-US", options);

      setDate(formattedDate);

      setLoading(false);
    } catch (error) {
      console.log(error);
      setLoading(false);
    }
  };

  const getUser = async () => {
    const response = await axios.get(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/user?userId=${cookies.userId}`
    );

    setUser(response.data.user);
  };

  const handleUpgradePlan = () => {
    setIsPlanNotification(false);
    router.push("/home/pricing");
  };

  useEffect(() => {
    getUser();
    myFunction();
  }, []);

  useEffect(() => {
    if (user) {
      const planId = user?.planId;

      if (!planId) {
        setIsPlanNotification(true);
      }
    }
  }, [user]);

  if (status === "authenticated" || cookies?.userId) {
    return (
      <>
        {loading ? (
          <Loader />
        ) : (
          <>
            <Modal
              title="Are you sure to cancel the plan?"
              open={isModalOpen}
              onOk={handleOk}
              onCancel={handleCancel}
              cancelText="Keep"
              okText="Cancel"
              closeIcon={null}
              className="model cancel-modal"
              centered
            >
              {/* <p>Are you sure to cancel your plan?</p> */}
              <CancelPlanModal planDetail={planDetail} date={date} />
            </Modal>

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
            </Modal>

            <div className="billing-main bv2">
              <div className="billing-head">
                <div>
                  <h1 className="bv2-title">Billing &amp; usage</h1>
                  <p className="bv2-sub">Your plan, what you&apos;ve used, and your payments.</p>
                </div>
                <Tabs
                  defaultActiveKey="1"
                  items={items}
                  onChange={onChageTab}
                />
              </div>

              {/* <div className="message-count">
                <div className="message-head"></div>
              </div> */}
              {activeTab === "1" && (
                <>
                  <section className="bv2-hero">
                    <div className="bv2-hero__plan">
                      <span className="bv2-hero__tag">Current plan</span>
                      <div className="bv2-hero__name">{planDetail?.name ? planDetail.name : "No plan yet"}</div>
                      <div className="bv2-hero__meta">
                        {[
                          plan?.duration ? `Billed ${plan.duration === "month" ? "monthly" : "yearly"}` : null,
                          date && date !== "Invalid Date"
                            ? `${plan?.isNextPlan === false ? "Ends" : "Renews"} ${date}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "Pick a plan to start chatting with customers."}
                      </div>
                      <div className="bv2-hero__btns">
                        <button className="bv2-btn bv2-btn--white" onClick={explorePlan}>
                          {planDetail?.name ? "Change plan" : "See plans"}
                        </button>
                        {planDetail?.name ? (
                          plan?.isNextPlan === false ? (
                            <span className="bv2-hero__cancelled">Cancelled, ends {date}</span>
                          ) : (
                            <button className="bv2-btn bv2-btn--ghost" onClick={() => setIsModalOpen(true)}>
                              Cancel plan
                            </button>
                          )
                        ) : null}
                      </div>
                    </div>
                    <div className="bv2-usage">
                      {[
                        {
                          label: "Messages",
                          v: Number(userDetails?.totalMessageCount ?? 0),
                          max: Number(userDetails?.plan?.messageLimit ?? planDetail?.messageLimit ?? 0),
                          tone: "blue",
                        },
                        {
                          label: "Assistants",
                          v: Number(userDetails?.noOfChatbotsUserCreated ?? 0),
                          max: Number(userDetails?.plan?.numberOfChatbot ?? planDetail?.numberOfChatbot ?? 0),
                          tone: "lav",
                        },
                      ].map((u) => {
                        const pct = u.max ? Math.min(100, Math.round((u.v / u.max) * 100)) : 0;
                        return (
                          <div key={u.label} className={`bv2-meter bv2-meter--${u.tone}`}>
                            <div className="bv2-meter__label">{u.label}</div>
                            <div className="bv2-meter__value">
                              {formatNumber(u.v)} <span>/ {formatNumber(u.max)}</span>
                            </div>
                            <div className="bv2-meter__bar" aria-hidden="true">
                              <div style={{ width: `${pct}%` }} />
                            </div>
                            <div className="bv2-meter__pct">{pct}% used</div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  <AddOnsDetail
                    date={date}
                    isNextPlan={plan?.isNextPlan}
                    planName={plan?.plan}
                  />
                  <h2 className="bv2-h">Payment history</h2>
                  <div className="bv2-card">
                    <PaymentTable />
                  </div>
                </>
              )}

              {activeTab === "2" && (
                <>
                  <VoicebotUsage firstPurchase={true}   />
                  <h2 className="bv2-h">Payment history</h2>
                  <div className="bv2-card">
                    <VoicebotPaymentHistory />
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </>
    );
  } else if (status === "unauthenticated") {
    redirect("/account/login");
  }
}

export default dynamic((): any => Promise.resolve(BillingAndUsage), {
  ssr: false,
});
