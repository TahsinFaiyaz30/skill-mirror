import { publicEnv, serverEnv } from "@/lib/config/env";
import { renderEmail } from "@/lib/email/layout";

export type ReportReadyEmailInput = {
  to: string;
  recipientName: string;
  sessionId: string;
  roleTitle: string;
  company: string;
  overallScore: number | null;
  verdict: string | null;
  isCompanyCandidate?: boolean;
  aiMode?: "live" | "pipeline" | "mock";
};

export type EmailDispatchResult = {
  sent: boolean;
  provider: "mock" | "resend" | "sendgrid" | "none";
  messageId?: string;
  error?: string;
};

const dispatchedLog: Array<
  ReportReadyEmailInput & {
    dispatchedAt: string;
    provider: EmailDispatchResult["provider"];
  }
> = [];

export function getDispatchedEmailsForTest() {
  return [...dispatchedLog];
}

export function clearDispatchedEmailsForTest() {
  dispatchedLog.length = 0;
}

export function buildReportReadyEmail(input: ReportReadyEmailInput) {
  const reportPath = input.isCompanyCandidate
    ? `/interview/${input.sessionId}/done`
    : `/report/${input.sessionId}`;
  const reportUrl = `${publicEnv.appUrl.replace(/\/$/, "")}${reportPath}`;
  const subject = `Your SkillMirror report for ${input.roleTitle} is ready`;
  const details: { label: string; value: string }[] = [
    { label: "Role", value: input.roleTitle },
    ...(input.company ? [{ label: "Company", value: input.company }] : []),
    ...(!input.isCompanyCandidate && input.overallScore !== null
      ? [
          {
            label: "Overall score",
            value: `${input.overallScore}/100${input.verdict ? ` · ${input.verdict}` : ""}`,
          },
        ]
      : []),
  ];
  const html = renderEmail({
    category: "Report ready",
    title: `Your ${input.roleTitle} interview report is ready`,
    preheader: `Review your evidence-backed SkillMirror interview report for ${input.roleTitle}.`,
    message: `Hi ${input.recipientName || "there"}, we finished analyzing your ${input.roleTitle} interview${input.company ? ` for ${input.company}` : ""}. Open your report to review timestamped evidence, competency breakdown, and coaching drills.`,
    details,
    action: { label: "View Report", url: reportUrl, showUrl: true },
    note: "You received this notification because you completed a SkillMirror interview.",
  });
  const text = [
    `Hi ${input.recipientName || "there"},`,
    `Your SkillMirror report for ${input.roleTitle}${input.company ? ` (${input.company})` : ""} is ready.`,
    !input.isCompanyCandidate && input.overallScore !== null
      ? `Overall score: ${input.overallScore}/100${input.verdict ? ` (${input.verdict})` : ""}`
      : "",
    `View Report: ${reportUrl}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { subject, html, text, reportUrl };
}

export async function sendReportReadyEmail(
  input: ReportReadyEmailInput,
): Promise<EmailDispatchResult> {
  const env = serverEnv();
  const { subject, html, text } = buildReportReadyEmail(input);

  if (
    publicEnv.aiMode === "mock" ||
    process.env.NEXT_PUBLIC_AI_MODE === "mock" ||
    input.aiMode === "mock"
  ) {
    dispatchedLog.push({
      ...input,
      dispatchedAt: new Date().toISOString(),
      provider: "mock",
    });
    console.info("SkillMirror mock email dispatched", {
      to: input.to,
      sessionId: input.sessionId,
      subject,
    });
    return { sent: true, provider: "mock", messageId: `mock-${input.sessionId}` };
  }

  const from = env.EMAIL_FROM ?? "SkillMirror <notifications@skillmirror.app>";

  if (env.RESEND_API_KEY) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to: [input.to], subject, html, text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return {
          sent: false,
          provider: "resend",
          error: `Resend HTTP ${response.status}`,
        };
      }
      const data = (await response.json().catch(() => ({}))) as { id?: string };
      return { sent: true, provider: "resend", messageId: data.id };
    } catch (error) {
      return {
        sent: false,
        provider: "resend",
        error: error instanceof Error ? error.message : "Resend request failed",
      };
    }
  }

  if (env.SENDGRID_API_KEY) {
    try {
      const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.SENDGRID_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: input.to }] }],
          from: { email: from },
          subject,
          content: [
            { type: "text/plain", value: text },
            { type: "text/html", value: html },
          ],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return {
          sent: false,
          provider: "sendgrid",
          error: `SendGrid HTTP ${response.status}`,
        };
      }
      return {
        sent: true,
        provider: "sendgrid",
        messageId: response.headers.get("x-message-id") ?? undefined,
      };
    } catch (error) {
      return {
        sent: false,
        provider: "sendgrid",
        error: error instanceof Error ? error.message : "SendGrid request failed",
      };
    }
  }

  console.info("SkillMirror email skipped (no email provider configured)", {
    sessionId: input.sessionId,
  });
  return { sent: false, provider: "none" };
}
