"use client";
import React, { useContext, useEffect, useState } from "react";
import "./accForm.scss";
import { Button, Form, Input, Modal, message } from "antd";
import ChangePasswordForm from "@/app/(secure)/chatbot/dashboard/_components/Modal/ChangePasswordForm";
import { useCookies } from "react-cookie";
import { UserDetailsContext } from "@/app/_helpers/client/Context/UserDetailsContext";
import axios from "axios";
import { error } from "console";
import {
  EMPTY_FIRST_LAST_NAME,
  EMPTY_NAME,
} from "../../_helpers/errorConstants";

function AccountForm() {
  const [visible, setVisible] = useState(false);
  const [profileImg, setProfileImg] = useCookies(["profile-img"]);
  const [isGoogleLogin, setIsGoogleLogin] = useState(false);
  /// get userDetails context
  const userDetailContext: any = useContext(UserDetailsContext);
  const userDetails = userDetailContext?.userDetails;

  const onFinish = async (e: any) => {
    // console.log(value);
    e.preventDefault();

    if (
      (userDetails.firstName == "" || userDetails.lastName == "") &&
      !isGoogleLogin
    ) {
      message.error(EMPTY_FIRST_LAST_NAME);
      return;
    } else if (userDetails?.fullName == "" && isGoogleLogin) {
      message.error(EMPTY_NAME);
      return;
    }

    const body = {
      firstName: userDetails?.firstName,
      lastName: userDetails?.lastName,
      fullName: userDetails?.fullName,
      // email: userDetails?.fullName,
      isGoogleUser: isGoogleLogin,
    };

    axios
      .post(
        `${process.env.NEXT_PUBLIC_WEBSITE_URL}/api/account/user/details/change`,
        body
      )
      .then((res) => {
        message.success(res?.data?.message);
      })
      .catch((error) => {
        message.error(error);
      });
  };

  const [userIdCookie] = useCookies(["userId"]);
  const [planInfo, setPlanInfo] = useState<{
    name?: string;
    messageLimit?: number;
    numberOfChatbot?: number;
    expiry?: string;
    chatbotsCreated?: number;
    messagesUsed?: number;
  } | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(true);

  useEffect(() => {
    if (profileImg["profile-img"]) {
      setIsGoogleLogin(true);
    }
  }, []);

  /// The header that normally populates the user-details context is hidden on
  /// /home/* pages, so load the profile here so Name/Email are never empty.
  useEffect(() => {
    const userId = userIdCookie?.userId;
    if (!userId) {
      setDetailsLoading(false);
      return;
    }
    let cancelled = false;
    fetch(
      `${process.env.NEXT_PUBLIC_WEBSITE_URL}api/account/user/details?userId=${userId}`,
      { method: "GET", cache: "no-store" }
    )
      .then((res) => res.json())
      .then((data) => {
        if (cancelled || !data) return;
        const set = userDetailContext?.handleChange;
        if (set) {
          if (!userDetails?.email) {
            set("firstName")(data?.firstName ?? "");
            set("lastName")(data?.lastName ?? "");
            set("fullName")(data?.fullName ?? "");
            set("email")(data?.email ?? "");
          }
        }
        // Accounts with a display name but no first/last name split (e.g.
        // Google sign-ups) edit a single Name field.
        if (!data?.firstName && data?.fullName) setIsGoogleLogin(true);
        setPlanInfo({
          name: data?.plan?.name,
          messageLimit: data?.plan?.messageLimit,
          numberOfChatbot: data?.plan?.numberOfChatbot,
          expiry: data?.planExpiry,
          chatbotsCreated: data?.noOfChatbotsUserCreated,
          messagesUsed: data?.userDetails?.totalMessageCount,
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setDetailsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userIdCookie?.userId]);

  const formatLimit = (v: any) =>
    v === undefined || v === null || v === ""
      ? "—"
      : String(v).toLowerCase() === "unlimited"
      ? "Unlimited"
      : Number(v).toLocaleString();
  const expiryText = planInfo?.expiry
    ? new Date(planInfo.expiry).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : null;
  return (
    <>
      <div className="account-form">
        <div className="account-plan-card">
          <div className="plan-card-main">
            <span className="plan-card-label">Current plan</span>
            <span className="plan-card-name">
              {detailsLoading ? "Loading…" : planInfo?.name || "No active plan"}
            </span>
            {expiryText ? (
              <span className="plan-card-sub">Renews / expires {expiryText}</span>
            ) : null}
          </div>
          <div className="plan-card-stats">
            <div>
              <span className="plan-card-label">Chatbots</span>
              <span className="plan-card-value">
                {planInfo?.chatbotsCreated ?? "—"} / {formatLimit(planInfo?.numberOfChatbot)}
              </span>
            </div>
            <div>
              <span className="plan-card-label">Messages used</span>
              <span className="plan-card-value">
                {planInfo?.messagesUsed ?? 0} / {formatLimit(planInfo?.messageLimit)}
              </span>
            </div>
          </div>
          <a className="plan-card-action" href="/home/pricing">
            {planInfo?.name ? "Change plan" : "View plans"}
          </a>
        </div>

        <h2 className="account-form-heading">User profile</h2>

        <form className="main-form-container">
          <div className="account-card">
            {isGoogleLogin ? (
              <div className="form-item w-50">
                <div className="form-items-direction">
                  <label className="item-label" htmlFor="fullName">
                    Name
                  </label>
                  <input
                    placeholder="Enter your Name"
                    onChange={(e) => {
                      userDetailContext?.handleChange("fullName")(e.target.value);
                    }}
                    value={userDetails?.fullName}
                  />
                </div>
              </div>
            ) : (
              <>
                <div className="form-item w-45">
                  {/* <Form.Item label='First Name' name={'firstName'} className=''> */}
                  <div className="form-items-direction">
                    <label className="item-label" htmlFor="firstName">
                      First Name
                    </label>
                    <input
                      placeholder="Enter your First Name"
                      onChange={(e) => {
                        userDetailContext?.handleChange("firstName")(
                          e.target.value
                        );
                      }}
                      value={userDetails?.firstName}
                    />
                  </div>
                </div>

                <div className="form-item w-45">
                  {/* <Form.Item label='Last Name' name={'lastName'} className=''> */}
                  <div className="form-items-direction">
                    <label className="item-label" htmlFor="lastName">
                      Last Name
                    </label>
                    <input
                      placeholder="Enter your Last Name"
                      onChange={(e) => {
                        userDetailContext?.handleChange("lastName")(
                          e.target.value
                        );
                      }}
                      value={userDetails?.lastName}
                    />
                  </div>
                  {/* </Form.Item> */}
                </div>
              </>
            )}

            <div className="form-item w-50 email">
              {/* <Form.Item label='Email' name={'email'} className='w-50 email'> */}
              <div className="form-items-direction">
                <label className="item-label email-label" htmlFor="">
                  Email
                </label>
                <input
                  placeholder={detailsLoading ? "Loading…" : "Email address"}
                  disabled={true}
                  value={userDetails?.email}
                />
              </div>
              {/* </Form.Item> */}
            </div>

            <div className="form-item w-50">
              {/* <Form.Item className='w-50'> */}
              <Button type="primary" htmlType="submit" onClick={onFinish}>
                Submit
              </Button>
              {/* </Form.Item> */}
            </div>
          </div>

          <div className="account-card">
            <div className="form-item w-50 api-key">
              {/* <Form.Item label='API Key' name={'apikey'} className='w-50 api-key'> */}
              {/* <Input placeholder='tuan@gmail.com' /> */}
              <div className="form-items-direction">
                <label className="item-label" htmlFor="">
                  API Key
                </label>
                <p className="api-key-text">Coming soon</p>
              </div>
              {/* </Form.Item> */}
            </div>
          </div>

          {!isGoogleLogin && (
            <div className="account-card">
              <div className="form-item">
                {/* <Form.Item label='Password' className=''> */}
                {/* <Input placeholder='Password' /> */}
                <div className="form-items-direction">
                  <label className="item-label" htmlFor="">
                    Password
                  </label>
                  <div
                    className="change-password"
                    onClick={() => setVisible(true)}
                  >
                    Change Password
                  </div>
                </div>
                {/* </Form.Item> */}
              </div>
            </div>
          )}

          <div className="account-card">
            <div className="form-item">
              <div className="form-items-direction">
                <div className="audit-log">
                  <p className="audit-log-label">Audit Log</p>
                  <p className="audit-log-value">Coming soon</p>
                </div>
              </div>
            </div>

            <div className="user-teams">
              <p className="user-teams-label">Users & Teams</p>
              <p className="user-teams-value">Coming soon</p>
            </div>
          </div>
        </form>

        <Modal
          centered
          title="Change Password"
          open={visible}
          // onOk={this.handleOk}
          onCancel={() => setVisible(false)}
          closeIcon={false}
          className="change-password-modal"
          width={585}
          footer={false}
        >
          <ChangePasswordForm
            setVisible={setVisible}
            isGoogleLogin={isGoogleLogin}
          />
        </Modal>
      </div>
    </>
  );
}

export default AccountForm;
