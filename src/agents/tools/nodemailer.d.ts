// Minimal types for the part of nodemailer we use (SMTP send in email-code-tools.ts).
// @types/nodemailer is not installed: adding it trips existing peer-dependency conflicts.
declare module "nodemailer" {
  type SmtpOptions = {
    host: string;
    port: number;
    secure: boolean;
    auth: { user: string; pass: string };
  };
  type Mail = { from: string; to: string; subject: string; text: string };
  type Transport = { sendMail(mail: Mail): Promise<unknown> };
  const nodemailer: { createTransport(options: SmtpOptions): Transport };
  export default nodemailer;
}
