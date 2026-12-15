"use client";
import React, { useEffect, useState } from "react";
import Image from "next/image";
import luciferIcon from "../../../../../../public/svgs/lucifer-ai-logo.svg";
import luciferWhite from "../../../../../../public/svgs/lucifer-ai-logo-white.svg";
import googleIcon from "../../../../../../public/google-icon-blue.svg";
import githubIcon from "../../../../../../public/github-icon-blue.svg";
import openEyeIcon from "../../../../../../public/svgs/open-eye.svg";
import closeEyeIcon from "../../../../../../public/svgs/close-eye.svg";

import "../login.scss";
import "../login-v2.scss";
import { signIn, useSession } from "next-auth/react";
import { LoadingOutlined } from "@ant-design/icons";
import { useUserService } from "../../../../_services/useUserService";
import { Spin, message } from "antd";
import CaptchaErrorMessage from "@/app/_components/CaptchaErrorMessage";
import useVerifyReCaptcha from "@/app/_helpers/useVerifyRecaptcha";

function LoginPage() {
  const { handleReCaptchaVerify, captchaVerifyMessage } = useVerifyReCaptcha();
  /// email and password messages state
  const [emailMessage, setEmailMessage]: any = useState("");
  const [passwordMessage, setPasswordMessage]: any = useState("");
  const [showPassword, setShowPassword] = useState(false);
  /// email and password storing state
  const [email, setEmail]: any = useState(null);
  const [password, setPassword]: any = useState(null);

  const { data: session, status } = useSession();

  const [loading, setLoading] = useState(false);
  const antIcon = (
    <LoadingOutlined
      style={{ fontSize: 24, color: "black", margin: "10px 0" }}
      spin
    />
  );
  // if (status === "authenticated") {
  //   const searchParams = new URLSearchParams(window.location.search);
  //   const key = searchParams.get("key");
  //   message.success(`Welcome Back ${session.user?.name}`).then(() => {
  //     if (!key) {
  //       console.log("redirected from here.....");

  //       window.location.href = "/chatbot";
  //     } else {
  //       window.location.href = String(key);
  //     }
  //   });
  // }

  useEffect(() => {
    if (status === "authenticated") {
      const searchParams = new URLSearchParams(window.location.search);
      const key = searchParams.get("key");
      message.success(`Welcome Back ${session.user?.name}`).then(() => {
        if (!key) {
          window.location.href = "/chatbot";
        } else {
          window.location.href = String(key);
        }
      });
    }
  }, [status]);

  const userService = useUserService();
  /// when the form is submitted
  const login = async () => {
    /// check if anything is empty
    let isCaptchaVerify = await handleReCaptchaVerify();
    if (email == null) {
      setEmailMessage("Email required.");
      return;
    }

    if (password == null) {
      setPasswordMessage("Please input your password!");
      return;
    }
    if (isCaptchaVerify) {
      setLoading(true);
      userService.login(email, password).then((data: any) => {
        if (!data?.username) {
          message.error(data);
        } else {
          const searchParams = new URLSearchParams(window.location.search);
          const key = searchParams.get("key");
          /// if the user is new and doesm't have any plan
          if (!data?.plan) {
            message.info(`Welcome ${data?.username}`);
            window.location.href = "/create-first-assistant";
            return;
          } else {
            message.info("Welcome back " + data?.username + "!");
            if (key == null) {
              window.location.href = "/chatbot";
            } else {
              window.location.href = String(key);
            }
          }

          // Replace the current history entry
          window.history.replaceState(null, "", window.location.href);
        }

        setLoading(false);
      });
    }
  };

  /// function to validate email
  const checkEmail = (e: any) => {
    let email: string = e?.target?.value.toLowerCase();
    if (email == "") {
      setEmailMessage("Please enter email");
      return;
    }
    setEmail(email);

    const pattern = /^\w+([-+.']\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*$/;
    //   message: "Invalid email address format",

    /// validate email
    const result = email?.match(pattern);

    if (!result) {
      setEmailMessage("Invalid email format.");
    } else {
      setEmailMessage("");
    }

    // const email.(pattern)
  };

  /// function to validate password
  const checkPassword = (e: any) => {
    let password: string = e?.target?.value;
    setPassword(password);

    if (!password.length) {
      setPasswordMessage("Password required.");
    } else {
      setPasswordMessage("");
    }
  };

  /// to toggle eye icon
  const togglePasswordVisibility = () => {
    setShowPassword(!showPassword);
  };

  // Google and Github signin method
  const handleSignIn = async (provider: string) => {
    try {
      await signIn(provider);
      // After successful sign-in, replace the current history entry
      // window.history.replaceState(null, "", window.location.href);
    } catch (error) {
      console.error("Sign-in error:", error);
    }
  };

  const submit = () => {
    if (emailMessage == "" && passwordMessage == "") login();
  };

  return (
    <div className="login-container lv2">
      {/* --------------------------brand panel------------------------------ */}
      <section className="lv2-brand" aria-hidden="true">
        <span className="lv2-blob lv2-blob--a" />
        <span className="lv2-blob lv2-blob--b" />
        <div className="lv2-logo">
          <Image src={luciferWhite} alt="Torri" height={36} style={{ width: "auto", height: 36 }} priority />
        </div>
        <div className="lv2-pitch">
          <h1>Your AI team answers, books and follows up, even while you sleep.</h1>
          <div className="lv2-chat">
            <div className="lv2-bubble lv2-bubble--in">Can someone come onsite on Friday?</div>
            <div className="lv2-bubble lv2-bubble--out">Sure, 10:00 or 14:30 are free. Shall I book 10:00?</div>
          </div>
          <div className="lv2-chips">
            <span>
              <b>24/7</b> always on
            </span>
            <span>
              <b>Leads</b> saved for you
            </span>
            <span>
              <b>Bookings</b> with your OK
            </span>
          </div>
        </div>
      </section>

      {/* --------------------------form------------------------------ */}
      <section className="lv2-side">
        <div className="lv2-form">
          <Image
            className="lv2-mobile-logo"
            src={luciferIcon}
            alt="Torri"
            onClick={() => (window.location.href = "/")}
            style={{ cursor: "pointer" }}
          />
          <h2>Welcome back</h2>
          <p className="lv2-sub">Log in to your Torri account.</p>

          <button type="button" className="lv2-oauth" onClick={() => handleSignIn("google")}>
            <Image src={googleIcon} alt="" width={20} height={20} />
            Continue with Google
          </button>
          <button type="button" className="lv2-oauth" onClick={() => handleSignIn("github")}>
            <Image src={githubIcon} alt="" width={20} height={20} />
            Continue with GitHub
          </button>

          <div className="lv2-or">
            <span />
            or
            <span />
          </div>

          <label className="lv2-field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              placeholder="you@business.com"
              onBlur={checkEmail}
              onKeyDown={(e) => e.key == "Enter" && submit()}
            />
            {emailMessage ? <em role="alert">{emailMessage}</em> : null}
          </label>

          <label className="lv2-field">
            <span>
              Password
              <a href="reset-password">Forgot?</a>
            </span>
            <span className="lv2-pass">
              <input
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                placeholder="Your password"
                onChange={checkPassword}
                onKeyDown={(e) => e.key == "Enter" && submit()}
              />
              <button
                type="button"
                className="lv2-eye"
                onClick={togglePasswordVisibility}
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                <Image src={showPassword ? openEyeIcon : closeEyeIcon} alt="" width={20} height={20} />
              </button>
            </span>
            {passwordMessage ? <em role="alert">{passwordMessage}</em> : null}
          </label>

          <CaptchaErrorMessage captchaVerifyMessage={captchaVerifyMessage} />

          <button type="button" className="lv2-submit" onClick={submit} disabled={loading}>
            {loading ? <Spin indicator={antIcon} /> : null}
            Log in
          </button>

          <p className="lv2-foot">
            New to Torri? <a href="/account/register">Create a free account</a>
          </p>
        </div>
      </section>
    </div>
  );
}

export default LoginPage;
