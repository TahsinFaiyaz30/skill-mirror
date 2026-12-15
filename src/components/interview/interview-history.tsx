"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Mic } from "lucide-react";
import type { UseQueryResult } from "@tanstack/react-query";
import { errorMessage, send, showError } from "@/lib/utils/client";
import {
  EmptyState,
  ErrorBanner,
  PaginationBar,
  SkeletonList,
  type PaginationInfo,
} from "@/components/common/state-primitives";
import type { SessionStatus } from "@/types/interview";

export type DashboardSession = {
  sessionId: string;
  roleTitle: string;
  company: string;
  lengthMinutes: number;
  displayStatus: SessionStatus | "interrupted";
  createdAt: string;
  durationMs: number | null;
  overallScore: number | null;
  verdict: string | null;
};
type Status = DashboardSession["displayStatus"];
// Plain-language status, its colour and where the row leads next.
const statusInfo: Record<
  Status,
  { label: string; tone: string; page: string | null; action: string }
> = {
  pending: {
    label: "Pending",
    tone: "",
    page: "prepare",
    action: "Continue",
  },
  completed: {
    label: "Report ready",
    tone: "success",
    page: "report",
    action: "View report",
  },
  processing: {
    label: "Preparing report",
    tone: "primary",
    page: "processing",
    action: "View status",
  },
  ended: {
    label: "Preparing report",
    tone: "primary",
    page: "processing",
    action: "View status",
  },
  failed: {
    label: "Report needs a retry",
    tone: "warning",
    page: "processing",
    action: "Retry report",
  },
  ready: {
    label: "Ready to start",
    tone: "",
    page: "setup",
    action: "Continue setup",
  },
  in_progress: {
    label: "In progress",
    tone: "primary",
    page: "live",
    action: "Continue",
  },
  draft: {
    label: "Not started",
    tone: "",
    page: "prepare",
    action: "Continue",
  },
  planning: {
    label: "Not started",
    tone: "",
    page: "prepare",
    action: "Continue",
  },
  interrupted: {
    label: "Stopped early",
    tone: "warning",
    page: null,
    action: "",
  },
  discarded: { label: "Discarded", tone: "", page: null, action: "" },
  superseded: { label: "Replaced", tone: "", page: null, action: "" },
};
const date = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

// Every interview with its status and the next step for it.
export function InterviewHistory({
  sessions,
  onPageChange,
}: {
  sessions: UseQueryResult<{
    items: DashboardSession[];
    pagination?: PaginationInfo;
  }>;
  onPageChange?: (offset: number) => void;
}) {
  const router = useRouter();
  const items = sessions.data?.items ?? [];
  const action = async (
    item: DashboardSession,
    name: "discard" | "partial",
  ) => {
    try {
      await send("/api/sessions/" + item.sessionId + "/" + name, "POST");
      if (name === "partial")
        router.push("/interview/" + item.sessionId + "/processing");
      else void sessions.refetch();
    } catch (error) {
      showError(error);
    }
  };
  if (sessions.isPending)
    return <SkeletonList rows={4} label="Loading interviews…" />;
  if (sessions.isError)
    return (
      <ErrorBanner
        message={errorMessage(sessions.error)}
        onRetry={() => void sessions.refetch()}
      />
    );
  if (!items.length)
    return (
      <EmptyState
        icon={<Mic size={24} aria-hidden="true" />}
        title="No interviews yet"
        description="Start a practice interview from Interview Studio and your scored reports and video moments will appear here."
        action={
          <Link className="button" href="/dashboard">
            Start practicing
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        }
      />
    );
  return (
    <div className="scroll">
      <table className="simple-table">
        <thead>
          <tr>
            {["Interview", "Date", "Status", "Score", ""].map((label) => (
              <th key={label || "action"} scope="col">
                {label || <span className="sr-only">Action</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const info = statusInfo[item.displayStatus];
            return (
              <tr key={item.sessionId}>
                <td>
                  <strong className="cell-title">{item.roleTitle}</strong>
                  <small>
                    {item.company} · {item.lengthMinutes} min
                  </small>
                </td>
                <td className="nowrap">{date(item.createdAt)}</td>
                <td>
                  <span className={"badge " + info.tone}>{info.label}</span>
                </td>
                <td>
                  {item.overallScore != null ? (
                    <strong className="score-cell">
                      {item.overallScore}
                      <small>/100</small>
                    </strong>
                  ) : (
                    <small>Not scored yet</small>
                  )}
                </td>
                <td className="action-cell">
                  {info.page && (
                    <Link
                      className={
                        "button sm " +
                        (item.displayStatus === "completed" ? "" : "secondary")
                      }
                      href={"/interview/" + item.sessionId + "/" + info.page}
                    >
                      {info.action}
                    </Link>
                  )}
                  {item.displayStatus === "interrupted" && (
                    <div className="cluster" style={{ gap: 8 }}>
                      {(item.durationMs ?? 0) >= 300000 && (
                        <button
                          className="button secondary sm"
                          onClick={() => void action(item, "partial")}
                        >
                          Generate partial report
                        </button>
                      )}
                      <button
                        className="button ghost sm danger"
                        onClick={() => {
                          if (confirm("Discard this interrupted interview?"))
                            void action(item, "discard");
                        }}
                      >
                        Discard
                      </button>
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {onPageChange && (
        <PaginationBar
          pagination={sessions.data?.pagination}
          onPageChange={onPageChange}
          itemLabel="interviews"
        />
      )}
    </div>
  );
}
