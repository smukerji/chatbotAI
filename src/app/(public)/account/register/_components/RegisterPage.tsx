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
import { redirect, useRouter } from "next/navigation";
import { useUserService } from "../../../../_services/useUserService";
import { Modal, Spin, message } from "antd";
import useVerifyReCaptcha from "@/app/_helpers/useVerifyRecaptcha";
import CaptchaErrorMessage from "@/app/_components/CaptchaErrorMessage";

function RegisterPage() {
  const router = useRouter();
  const { handleReCaptchaVerify, captchaVerifyMessage } = useVerifyReCaptcha();
  /// irst name, last name, email and password messages state
  const [emailMessage, setEmailMessage]: any = useState("");
  const [passwordMessage, setPasswordMessage]: any = useState("");
  const [firstNameMessage, setFirstNameMessage]: any = useState("");
  const [lastNameMessage, setLastNameMessage]: any = useState("");
  const [showPassword, setShowPassword] = useState(false);

  /// first name, last name, email and password storing state
  const [email, setEmail]: any = useState(null);
  const [password, setPassword]: any = useState(null);
  const [firstName, setFirstName]: any = useState(null);
  const [lastName, setLastName]: any = useState(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const { status } = useSession();
  const [loading, setLoading] = useState(false);
  const [modelLoading, setModelLoading] = useState(false);
  const antIcon = (
    <LoadingOutlined
      style={{ fontSize: 24, color: "#9FA5C9", margin: "4px 0" }}
      spin
    />
  );

  useEffect(() => {
    if (status === "authenticated") {
      // redirect("/chatbot");
      // router.push("/chatbot");
      message.success("Registered Successfully").then(() => {
        window.location.href = "/chatbot";
      });
    }
  }, [status]);
  const userService = useUserService();

  /// when the form is submitted
  const register = async () => {
    let isCaptchaVerify = await handleReCaptchaVerify();
    /// check if anything is empty or not
    if (firstName == null) {
      setFirstNameMessage("Please input your First Name!");
      return;
    }

    if (lastName == null) {
      setLastNameMessage("Please input your Last Name!");
      return;
    }

    if (email == null) {
      setEmailMessage("Invalid email address format");
      return;
    }

    if (password == null) {
      setPasswordMessage("Please input your password!");
      return;
    }
    setIsModalOpen(true);
    if (isCaptchaVerify) {
      // setLoading(true);
      // await userService
      //   .register({
      //     username: `${firstName}_${lastName}`,
      //     email,
      //     password,
      //     id: "",
      //   })
      //   .then((data: any) => {
      //     if (data) {
      //       if (data?.message) message.success(data?.message);
      //       else message.error(data);
      //     }
      //     setLoading(false);
      //   });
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

    /// validate email
    const result = email?.match(pattern);

    if (!result) {
      setEmailMessage("Invalid email address format");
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
      setPasswordMessage("Please input your password!");
    } else {
      setPasswordMessage("");
    }
  };

  /// function to validate first name
  const checkFirstName = (e: any) => {
    let firstName: string = e?.target?.value;
    setFirstName(firstName);

    if (!firstName.length) {
      setFirstNameMessage("Please input your First Name!");
    } else {
      setFirstNameMessage("");
    }
  };

  /// function to validate last name
  const checklastName = (e: any) => {
    let lastName: string = e?.target?.value;
    setLastName(lastName);

    if (!lastName.length) {
      setLastNameMessage("Please input your Last Name!");
    } else {
      setLastNameMessage("");
    }
  };

  /// to toggle eye icon
  const togglePasswordVisibility = () => {
    setShowPassword(!showPassword);
  };

  const handleOk = async () => {
    setModelLoading(true);

    await userService
      .register({
        username: `${firstName}_${lastName}`,
        email,
        password,
        id: "",
      })
      .then((data: any) => {
        if (data) {
          if (data?.message) message.success(data?.message);
          else message.error(data);
        }
        setModelLoading(false);
      });
  };

  const handleCancel = () => {
    setIsModalOpen(false);
  };

  // Google and Github signin method
  const handleSignIn = async (provider: string) => {
    try {
      window.history.replaceState(null, "", window.location.href);
      await signIn(provider);

      // After successful sign-in, replace the current history entry
    } catch (error) {
      console.error("Sign-in error:", error);
    }
  };

  const fieldsValid = () =>
    emailMessage == "" &&
    passwordMessage == "" &&
    firstNameMessage == "" &&
    lastNameMessage == "";

  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key == "Enter") if (fieldsValid()) register();
  };

  return (
    <>
      <Modal
        title="Verify your email to sign up"
        open={isModalOpen}
        onCancel={handleCancel}
        footer={[
          <div key="footer" className="auth-v2__modal-footer">
            <button
              type="button"
              disabled={modelLoading}
              onClick={handleOk}
              key="submit"
              className="auth-v2__modal-btn"
            >
              Verify
            </button>
            {modelLoading && (
              <Spin style={{ width: "100%" }} indicator={antIcon} />
            )}
            <p>
              Thank you for choosing us, we wish you a smooth communication
              journey.
            </p>
          </div>,
        ]}
        className="model"
        wrapClassName="auth-v2-modal"
        centered
        width={520}
      >
        <p>
          To complete the signup process, please click on the button below.
          Please note that by completing your signup you are agreeing to our{" "}
          <a>Term of Service</a> and <a>Privacy Policy</a>
        </p>
      </Modal>

      <div className="auth-v2">
        <AuthBrandPanel variant="register" />

        <main className="auth-v2__main">
          <div className="auth-v2__card">
            <div className="auth-v2__head">
              <h1>Create your account</h1>
              <p>Set up your first AI assistant in minutes.</p>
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
              <div className="auth-v2__row">
                <div className="auth-v2__field">
                  <label className="auth-v2__label" htmlFor="register-first">
                    First name
                  </label>
                  <div
                    className={`auth-v2__control${firstNameMessage ? " is-invalid" : ""}`}
                  >
                    <input
                      id="register-first"
                      type="text"
                      autoComplete="given-name"
                      placeholder="Jane"
                      aria-invalid={!!firstNameMessage}
                      aria-describedby={
                        firstNameMessage ? "register-first-error" : undefined
                      }
                      onChange={checkFirstName}
                      onKeyDown={onEnter}
                    />
                  </div>
                  <FieldError
                    id="register-first-error"
                    message={firstNameMessage}
                  />
                </div>
                <div className="auth-v2__field">
                  <label className="auth-v2__label" htmlFor="register-last">
                    Last name
                  </label>
                  <div
                    className={`auth-v2__control${lastNameMessage ? " is-invalid" : ""}`}
                  >
                    <input
                      id="register-last"
                      type="text"
                      autoComplete="family-name"
                      placeholder="Doe"
                      aria-invalid={!!lastNameMessage}
                      aria-describedby={
                        lastNameMessage ? "register-last-error" : undefined
                      }
                      onChange={checklastName}
                      onKeyDown={onEnter}
                    />
                  </div>
                  <FieldError
                    id="register-last-error"
                    message={lastNameMessage}
                  />
                </div>
              </div>

              <div className="auth-v2__field">
                <label className="auth-v2__label" htmlFor="register-email">
                  Work email
                </label>
                <div
                  className={`auth-v2__control${emailMessage ? " is-invalid" : ""}`}
                >
                  <input
                    id="register-email"
                    type="text"
                    inputMode="email"
                    autoComplete="email"
                    placeholder="you@company.com"
                    aria-invalid={!!emailMessage}
                    aria-describedby={
                      emailMessage ? "register-email-error" : undefined
                    }
                    onBlur={checkEmail}
                    onKeyDown={onEnter}
                  />
                </div>
                <FieldError id="register-email-error" message={emailMessage} />
              </div>

              <div className="auth-v2__field">
                <label className="auth-v2__label" htmlFor="register-password">
                  Password
                </label>
                <div
                  className={`auth-v2__control${passwordMessage ? " is-invalid" : ""}`}
                >
                  <input
                    id="register-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="Create a password"
                    aria-invalid={!!passwordMessage}
                    aria-describedby={
                      passwordMessage ? "register-password-error" : undefined
                    }
                    onChange={checkPassword}
                    onKeyDown={onEnter}
                  />
                  <EyeToggle
                    shown={showPassword}
                    onToggle={togglePasswordVisibility}
                  />
                </div>
                <FieldError
                  id="register-password-error"
                  message={passwordMessage}
                />
              </div>

              <CaptchaErrorMessage captchaVerifyMessage={captchaVerifyMessage} />
            </div>

            <div className="auth-v2__cta-wrap">
              <button
                type="button"
                className="auth-v2__cta"
                aria-busy={loading}
                onClick={() => {
                  if (fieldsValid()) register();
                }}
              >
                Create account
              </button>
              {loading && <Spin indicator={antIcon} />}
            </div>

            <p className="auth-v2__foot">
              Already have an account? <a href="/account/login">Log in</a>
            </p>
          </div>
        </main>
      </div>
    </>
  );
}

export default RegisterPage;
