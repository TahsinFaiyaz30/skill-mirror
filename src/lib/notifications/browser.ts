export type BrowserNotificationPayload = {
  sessionId: string;
  roleTitle: string;
  company: string;
  reportUrl: string;
};

export const RECENTLY_ENDED_SESSION_KEY = "skillmirror:recently-ended-session";

/**
 * Non-intrusively requests browser Notification permission when still in default state.
 * Never throws in unsupported environments (SSR, older browsers, headless runners).
 */
export async function requestBrowserNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  if (Notification.permission !== "default") {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * Triggers a native browser notification when the tab is hidden (`document.hidden`)
 * and notification permission has been granted.
 */
export function notifyReportReadyInBrowser(
  payload: BrowserNotificationPayload,
  options: { onlyWhenHidden?: boolean } = {},
): boolean {
  const onlyWhenHidden = options.onlyWhenHidden ?? true;
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return false;
  }
  if (Notification.permission !== "granted") {
    return false;
  }
  if (onlyWhenHidden && typeof document !== "undefined" && !document.hidden) {
    return false;
  }
  try {
    const notification = new Notification("Your SkillMirror report is ready", {
      body: `${payload.roleTitle}${payload.company ? ` · ${payload.company}` : ""} — click to view your report.`,
      tag: `skillmirror-report-${payload.sessionId}`,
    });
    notification.onclick = () => {
      try {
        window.focus();
        window.location.assign(payload.reportUrl);
      } catch {
        /* Ignore navigation errors in restricted frames */
      }
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}

export type SessionStatusSnapshot = {
  sessionId: string;
  roleTitle: string;
  company: string;
  status: string;
  kind?: string;
};

/**
 * Pure transition detector used by the Dashboard realtime & polling watcher.
 * Returns sessions that transitioned from an active processing state into `completed`
 * and have not been announced yet.
 */
export function detectNewlyReadySessions(
  previousProcessingIds: ReadonlySet<string>,
  alreadyNotifiedIds: ReadonlySet<string>,
  currentSessions: readonly SessionStatusSnapshot[],
): SessionStatusSnapshot[] {
  const ready: SessionStatusSnapshot[] = [];
  for (const session of currentSessions) {
    if (
      session.status === "completed" &&
      previousProcessingIds.has(session.sessionId) &&
      !alreadyNotifiedIds.has(session.sessionId)
    ) {
      ready.push(session);
    }
  }
  return ready;
}
