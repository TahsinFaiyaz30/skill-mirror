"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, LoaderCircle, RefreshCw, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { publicEnv } from "@/lib/config/env";
import { browserSupabase } from "@/lib/supabase/client";
import {
  detectNewlyReadySessions,
  notifyReportReadyInBrowser,
  RECENTLY_ENDED_SESSION_KEY,
} from "@/lib/notifications/browser";
import { errorMessage, requestJSON, send } from "@/lib/utils/client";
import type { DashboardSession } from "./interview-history";

type SessionsResponse = {
  items: (DashboardSession & {
    kind?: string;
    processingError?: string | null;
  })[];
};

type StatusResponse = {
  sessionStatus: string;
  reportStatus: string | null;
  progress: number;
  step: string | null;
  error: string | null;
};

const stepLabels: Record<string, string> = {
  verify_media: "Verifying recording & assembling audio",
  transcribe: "Transcribing speech with word timestamps",
  align: "Aligning transcript & extracting key moments",
  rescore: "Evaluating answers against rubric",
  tone: "Analyzing vocal delivery",
  score: "Calculating deterministic scores",
  narrate: "Generating coaching feedback",
  finalize: "Finalizing report",
};

function ProcessingCard({
  session,
  onRetry,
}: {
  session: SessionsResponse["items"][number];
  onRetry: (sessionId: string) => void;
}) {
  const isProcessing =
    session.displayStatus === "processing" || session.displayStatus === "ended";
  const isFailed = session.displayStatus === "failed";
  const detail = useQuery({
    queryKey: ["session-status", session.sessionId],
    queryFn: () =>
      requestJSON<StatusResponse>(
        `/api/sessions/${session.sessionId}/status`,
      ),
    enabled: isProcessing,
    refetchInterval: isProcessing ? 2000 : false,
  });

  const progress = detail.data?.progress ?? 10;
  const stepLabel = detail.data?.step
    ? (stepLabels[detail.data.step] ?? "Processing interview")
    : "Queued for background processing";

  return (
    <div
      className="card stack-sm"
      data-testid="processing-status-card"
      data-session-id={session.sessionId}
      style={{
        borderColor: isFailed
          ? "var(--warning)"
          : "color-mix(in srgb, var(--primary) 45%, var(--border))",
      }}
    >
      <div className="spread">
        <div className="cluster">
          {isFailed ? (
            <AlertTriangle size={18} className="text-warning" aria-hidden />
          ) : (
            <LoaderCircle size={18} className="spin" aria-hidden />
          )}
          <div>
            <strong>
              {session.roleTitle}
              {session.company ? ` · ${session.company}` : ""}
            </strong>
            <p className="muted" style={{ margin: 0, fontSize: "0.875rem" }}>
              {isFailed
                ? detail.data?.error || "Report processing encountered an error."
                : `${stepLabel} (${progress}%)`}
            </p>
          </div>
        </div>
        {isFailed ? (
          <button
            type="button"
            className="button ghost"
            onClick={() => onRetry(session.sessionId)}
          >
            <RefreshCw size={14} aria-hidden /> Retry
          </button>
        ) : (
          <span className="badge primary">Processing in background</span>
        )}
      </div>
      {isProcessing && (
        <progress
          aria-label={`Processing ${session.roleTitle}`}
          value={progress}
          max={100}
          style={{ width: "100%" }}
        />
      )}
    </div>
  );
}

export function ProcessingStatusBanner({ userId }: { userId: string | null }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const trackedProcessing = useRef<Set<string>>(new Set());
  const notifiedReady = useRef<Set<string>>(new Set());
  const [readyHighlights, setReadyHighlights] = useState<
    Array<{ sessionId: string; roleTitle: string; company: string; href: string }>
  >([]);

  useEffect(() => {
    try {
      const recent = sessionStorage.getItem(RECENTLY_ENDED_SESSION_KEY);
      if (recent) {
        trackedProcessing.current.add(recent);
      }
    } catch {
      /* sessionStorage unavailable */
    }
  }, []);

  const sessions = useQuery({
    queryKey: ["dashboard-sessions"],
    queryFn: () => requestJSON<SessionsResponse>("/api/sessions?limit=12"),
    enabled: Boolean(userId),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      const hasActive =
        items.some(
          (item) =>
            item.displayStatus === "processing" ||
            item.displayStatus === "ended",
        ) || trackedProcessing.current.size > notifiedReady.current.size;
      return hasActive ? 2000 : 15000;
    },
  });

  // Layer 1: Supabase Realtime subscription filtered by user_id
  useEffect(() => {
    if (!userId || !publicEnv.supabaseUrl || !publicEnv.supabaseAnonKey) return;
    let active = true;
    try {
      const supabase = browserSupabase();
      const channel = supabase
        .channel(`interview-sessions-${userId}`)
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "interview_sessions",
            filter: `user_id=eq.${userId}`,
          },
          () => {
            if (!active) return;
            void queryClient.invalidateQueries({
              queryKey: ["dashboard-sessions"],
            });
          },
        )
        .subscribe();
      return () => {
        active = false;
        void supabase.removeChannel(channel);
      };
    } catch {
      return undefined;
    }
  }, [queryClient, userId]);

  // Detect transitions from processing -> completed and fire Toast + Browser Notification
  useEffect(() => {
    const items = sessions.data?.items;
    if (!items?.length) return;

    for (const item of items) {
      if (
        item.displayStatus === "processing" ||
        item.displayStatus === "ended"
      ) {
        trackedProcessing.current.add(item.sessionId);
      }
    }

    const newlyReady = detectNewlyReadySessions(
      trackedProcessing.current,
      notifiedReady.current,
      items.map((item) => ({
        sessionId: item.sessionId,
        roleTitle: item.roleTitle,
        company: item.company,
        status: item.displayStatus,
        kind: item.kind,
      })),
    );

    if (!newlyReady.length) return;

    for (const ready of newlyReady) {
      notifiedReady.current.add(ready.sessionId);
      const href =
        ready.kind === "company"
          ? `/interview/${ready.sessionId}/done`
          : `/interview/${ready.sessionId}/report`;

      toast.success("Your interview report is ready!", {
        description: `${ready.roleTitle}${ready.company ? ` · ${ready.company}` : ""}`,
        action: {
          label: "View Report",
          onClick: () => router.push(href),
        },
        duration: 12000,
      });

      notifyReportReadyInBrowser({
        sessionId: ready.sessionId,
        roleTitle: ready.roleTitle,
        company: ready.company,
        reportUrl: href,
      });

      setReadyHighlights((prev) =>
        prev.some((x) => x.sessionId === ready.sessionId)
          ? prev
          : [
              {
                sessionId: ready.sessionId,
                roleTitle: ready.roleTitle,
                company: ready.company,
                href,
              },
              ...prev,
            ].slice(0, 3),
      );
      try {
        if (
          sessionStorage.getItem(RECENTLY_ENDED_SESSION_KEY) === ready.sessionId
        ) {
          sessionStorage.removeItem(RECENTLY_ENDED_SESSION_KEY);
        }
      } catch {
        /* ignore */
      }
    }
  }, [router, sessions.data]);

  async function retryProcessing(sessionId: string) {
    try {
      trackedProcessing.current.add(sessionId);
      await send(`/api/sessions/${sessionId}/process`, "POST");
      toast.info("Re-queued report processing.");
      void queryClient.invalidateQueries({ queryKey: ["dashboard-sessions"] });
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  const activeItems = (sessions.data?.items ?? []).filter(
    (item) =>
      item.displayStatus === "processing" ||
      item.displayStatus === "ended" ||
      item.displayStatus === "failed",
  );

  if (!activeItems.length && !readyHighlights.length) return null;

  return (
    <section
      aria-label="Interview report status"
      className="stack-sm"
      style={{ marginBottom: "1.25rem" }}
    >
      {activeItems.map((session) => (
        <ProcessingCard
          key={session.sessionId}
          session={session}
          onRetry={(id) => void retryProcessing(id)}
        />
      ))}
      {readyHighlights.map((item) => (
        <div
          key={item.sessionId}
          className="card spread"
          data-testid="report-ready-card"
          data-session-id={item.sessionId}
          style={{
            borderColor: "color-mix(in srgb, var(--success) 55%, var(--border))",
          }}
        >
          <div className="cluster">
            <CheckCircle2 size={18} className="text-success" aria-hidden />
            <div>
              <strong>Report ready: {item.roleTitle}</strong>
              {item.company && (
                <p className="muted" style={{ margin: 0, fontSize: "0.875rem" }}>
                  {item.company}
                </p>
              )}
            </div>
          </div>
          <Link href={item.href} className="button primary">
            View Report
          </Link>
        </div>
      ))}
    </section>
  );
}
