import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildReportReadyEmail,
  clearDispatchedEmailsForTest,
  getDispatchedEmailsForTest,
  sendReportReadyEmail,
} from "@/lib/notifications/email";
import {
  detectNewlyReadySessions,
  notifyReportReadyInBrowser,
  requestBrowserNotificationPermission,
} from "@/lib/notifications/browser";

describe("3-layer notification system (Phase 3)", () => {
  beforeEach(() => {
    clearDispatchedEmailsForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("builds transactional email with direct /report/[id] link for practice and /done link for company", () => {
    const practice = buildReportReadyEmail({
      to: "alex@example.test",
      recipientName: "Alex",
      sessionId: "sess-123",
      roleTitle: "Staff Engineer",
      company: "Northstar",
      overallScore: 84,
      verdict: "Strong hire signal",
    });
    expect(practice.reportUrl).toMatch(/\/report\/sess-123$/);
    expect(practice.subject).toContain("Staff Engineer");
    expect(practice.html).toContain("/report/sess-123");
    expect(practice.html).toContain("84/100");

    const company = buildReportReadyEmail({
      to: "cand@example.test",
      recipientName: "Jordan",
      sessionId: "sess-456",
      roleTitle: "Backend Engineer",
      company: "Acme",
      overallScore: 78,
      verdict: "Recommend advance",
      isCompanyCandidate: true,
    });
    expect(company.reportUrl).toMatch(/\/interview\/sess-456\/done$/);
    expect(company.html).not.toContain("78/100");
  });

  it("dispatches mock email cleanly in mock mode without network calls", async () => {
    const res = await sendReportReadyEmail({
      to: "mock@example.test",
      recipientName: "Mock User",
      sessionId: "sess-mock-1",
      roleTitle: "Frontend Engineer",
      company: "DemoCorp",
      overallScore: 91,
      verdict: "Strong hire signal",
      aiMode: "mock",
    });
    expect(res).toMatchObject({ sent: true, provider: "mock" });
    expect(getDispatchedEmailsForTest()).toHaveLength(1);
    expect(getDispatchedEmailsForTest()[0].sessionId).toBe("sess-mock-1");
  });

  it("dispatches via Resend when RESEND_API_KEY is configured and SendGrid when SENDGRID_API_KEY is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_AI_MODE", "live");
    vi.stubEnv("RESEND_API_KEY", "re_test_123");
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "email_resend_1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const resendRes = await sendReportReadyEmail({
      to: "user@example.test",
      recipientName: "Taylor",
      sessionId: "sess-resend",
      roleTitle: "SRE",
      company: "CloudCo",
      overallScore: 80,
      verdict: "Hire signal",
      aiMode: "live",
    });
    expect(resendRes).toEqual({
      sent: true,
      provider: "resend",
      messageId: "email_resend_1",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({ method: "POST" }),
    );

    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("SENDGRID_API_KEY", "sg_test_456");
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 202, headers: { "x-message-id": "sg_1" } }),
    );
    const sgRes = await sendReportReadyEmail({
      to: "user@example.test",
      recipientName: "Taylor",
      sessionId: "sess-sg",
      roleTitle: "SRE",
      company: "CloudCo",
      overallScore: 80,
      verdict: "Hire signal",
      aiMode: "live",
    });
    expect(sgRes).toEqual({
      sent: true,
      provider: "sendgrid",
      messageId: "sg_1",
    });
  });

  it("requests browser notification permission non-intrusively and only notifies when document.hidden is true", async () => {
    const created: Array<{ title: string; options?: NotificationOptions }> = [];
    const requestPermission = vi.fn(async () => "granted" as const);
    class MockNotification {
      static permission: NotificationPermission = "default";
      static requestPermission = requestPermission;
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        created.push({ title, options });
      }
    }
    vi.stubGlobal("window", { focus: vi.fn(), location: { assign: vi.fn() } });
    vi.stubGlobal("Notification", MockNotification);

    expect(await requestBrowserNotificationPermission()).toBe("granted");
    expect(requestPermission).toHaveBeenCalledTimes(1);

    MockNotification.permission = "granted";
    vi.stubGlobal("document", { hidden: false });
    expect(
      notifyReportReadyInBrowser({
        sessionId: "s-1",
        roleTitle: "Engineer",
        company: "Acme",
        reportUrl: "/interview/s-1/report",
      }),
    ).toBe(false);
    expect(created).toHaveLength(0);

    vi.stubGlobal("document", { hidden: true });
    expect(
      notifyReportReadyInBrowser({
        sessionId: "s-1",
        roleTitle: "Engineer",
        company: "Acme",
        reportUrl: "/interview/s-1/report",
      }),
    ).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].title).toContain("report is ready");
  });

  it("detects processing -> completed transitions once without duplicate notifications", () => {
    const tracked = new Set(["s-1", "s-2"]);
    const notified = new Set(["s-2"]);
    const current = [
      { sessionId: "s-1", roleTitle: "Backend", company: "A", status: "completed" },
      { sessionId: "s-2", roleTitle: "Frontend", company: "B", status: "completed" },
      { sessionId: "s-3", roleTitle: "Data", company: "C", status: "processing" },
    ];
    const newlyReady = detectNewlyReadySessions(tracked, notified, current);
    expect(newlyReady.map((s) => s.sessionId)).toEqual(["s-1"]);
  });
});
