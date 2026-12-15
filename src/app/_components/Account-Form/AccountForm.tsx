"use client";
import React, { useContext, useEffect, useState } from "react";
import "./accForm.scss";
import "./account-v2.scss";
import { Modal, message } from "antd";
import ChangePasswordForm from "@/app/(secure)/chatbot/dashboard/_components/Modal/ChangePasswordForm";
import { useCookies } from "react-cookie";
import { UserDetailsContext } from "@/app/_helpers/client/Context/UserDetailsContext";
import axios from "axios";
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

  useEffect(() => {
    if (profileImg["profile-img"]) {
      setIsGoogleLogin(true);
    }
  }, []);
  const displayName =
    (isGoogleLogin ? userDetails?.fullName : [userDetails?.firstName, userDetails?.lastName].filter(Boolean).join(" ")) ||
    userDetails?.fullName ||
    "Your account";
  const planName = userDetails?.plan?.name;

  return (
    <div className="account-form av2-acc">
      <section className="av2-hero">
        <span className="av2-hero__avatar" aria-hidden="true">
          {String(displayName)[0]?.toUpperCase()}
        </span>
        <div className="av2-hero__who">
          <div className="av2-hero__name">{displayName}</div>
          <div className="av2-hero__mail">{userDetails?.email}</div>
        </div>
        {planName ? <span className="av2-hero__plan">{planName} plan</span> : null}
      </section>

      <div className="av2-cols">
        <form className="av2-card av2-profile" onSubmit={onFinish}>
          <h2 className="av2-h">Profile</h2>
          <div className="av2-grid">
            {isGoogleLogin ? (
              <label className="av2-field av2-field--wide">
                <span>Full name</span>
                <input
                  id="fullName"
                  value={userDetails?.fullName ?? ""}
                  onChange={(e) => userDetailContext?.handleChange("fullName")(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label className="av2-field">
                  <span>First name</span>
                  <input
                    id="firstName"
                    value={userDetails?.firstName ?? ""}
                    onChange={(e) => userDetailContext?.handleChange("firstName")(e.target.value)}
                  />
                </label>
                <label className="av2-field">
                  <span>Last name</span>
                  <input
                    id="lastName"
                    value={userDetails?.lastName ?? ""}
                    onChange={(e) => userDetailContext?.handleChange("lastName")(e.target.value)}
                  />
                </label>
              </>
            )}
            <label className="av2-field av2-field--wide">
              <span>Email</span>
              <input disabled value={userDetails?.email ?? ""} />
            </label>
          </div>
          <div className="av2-actions">
            <button type="submit" className="av2-btn">
              Save changes
            </button>
          </div>
        </form>

        <section className="av2-card av2-signin">
          <h2 className="av2-h">Sign-in</h2>
          {isGoogleLogin ? (
            <div className="av2-row">
              <span>Google account</span>
              <span className="av2-ok">Linked</span>
            </div>
          ) : (
            <div className="av2-row">
              <span>Password</span>
              <button type="button" className="av2-link" onClick={() => setVisible(true)}>
                Change
              </button>
            </div>
          )}
          <div className="av2-row">
            <span>Email</span>
            <span className="av2-muted">{userDetails?.email}</span>
          </div>
          <p className="av2-note">Team members and API keys are coming soon.</p>
        </section>
      </div>

      <Modal
        centered
        title="Change Password"
        open={visible}
        onCancel={() => setVisible(false)}
        closeIcon={false}
        className="change-password-modal"
        width={585}
        footer={false}
      >
        <ChangePasswordForm setVisible={setVisible} isGoogleLogin={isGoogleLogin} />
      </Modal>
    </div>
  );
}

export default AccountForm;
