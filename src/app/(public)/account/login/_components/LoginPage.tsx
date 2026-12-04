"use client";
import React, { useEffect, useState } from "react";
import AuthBrandPanel from "../../_components/AuthBrandPanel";
import {
  EyeToggle,
  FieldError,
  GithubIcon,
  GoogleIcon,
} from "../../_components/AuthBits";

import "../../_components/auth-v2.scss";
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
      style={{ fontSize: 24, color: "#9FA5C9", margin: "4px 0" }}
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

  return (
    <div className="auth-v2">
      <AuthBrandPanel variant="login" />

      <main className="auth-v2__main">
        <div className="auth-v2__card">
          <div className="auth-v2__head">
            <h1>Welcome back</h1>
            <p>Log in to manage your assistants.</p>
          </div>

          <div className="auth-v2__social">
            <button
              type="button"
              className="auth-v2__social-btn auth-v2__social-btn--google"
              onClick={() => handleSignIn("google")}
            >
              <GoogleIcon />
              Continue with Google
            </button>
            <button
              type="button"
              className="auth-v2__social-btn"
              onClick={() => handleSignIn("github")}
            >
              <GithubIcon />
              GitHub
            </button>
          </div>

          <div className="auth-v2__divider">or with email</div>

          <div className="auth-v2__fields">
            <div className="auth-v2__field">
              <label className="auth-v2__label" htmlFor="login-email">
                Email
              </label>
              <div
                className={`auth-v2__control${emailMessage ? " is-invalid" : ""}`}
              >
                <input
                  id="login-email"
                  type="text"
                  inputMode="email"
                  autoComplete="email"
                  placeholder="you@company.com"
                  aria-invalid={!!emailMessage}
                  aria-describedby={emailMessage ? "login-email-error" : undefined}
                  onBlur={checkEmail}
                  onKeyDown={(e) => {
                    if (e.key == "Enter")
                      if (emailMessage == "" && passwordMessage == "") login();
                  }}
                />
              </div>
              <FieldError id="login-email-error" message={emailMessage} />
            </div>

            <div className="auth-v2__field">
              <div className="auth-v2__label-row">
                <label className="auth-v2__label" htmlFor="login-password">
                  Password
                </label>
                <a href="reset-password">Forgot password?</a>
              </div>
              <div
                className={`auth-v2__control${passwordMessage ? " is-invalid" : ""}`}
              >
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  aria-invalid={!!passwordMessage}
                  aria-describedby={
                    passwordMessage ? "login-password-error" : undefined
                  }
                  onChange={checkPassword}
                  onKeyDown={(e) => {
                    if (e.key == "Enter")
                      if (emailMessage == "" && passwordMessage == "") login();
                  }}
                />
                <EyeToggle
                  shown={showPassword}
                  onToggle={togglePasswordVisibility}
                />
              </div>
              <FieldError id="login-password-error" message={passwordMessage} />
            </div>

            <CaptchaErrorMessage captchaVerifyMessage={captchaVerifyMessage} />
          </div>

          <div className="auth-v2__cta-wrap">
            <button
              type="button"
              className="auth-v2__cta"
              aria-busy={loading}
              onClick={() => {
                if (emailMessage == "" && passwordMessage == "") login();
              }}
            >
              {loading ? "Logging in…" : "Log in"}
            </button>
            {loading && <Spin indicator={antIcon} />}
          </div>

          <p className="auth-v2__foot">
            New to Torri? <a href="/account/register">Create an account</a>
          </p>
        </div>
      </main>
    </div>
  );
}

export default LoginPage;
