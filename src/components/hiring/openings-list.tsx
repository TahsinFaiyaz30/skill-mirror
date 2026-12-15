"use client";
import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import {
  BriefcaseBusiness,
  CircleCheck,
  LockKeyhole,
  Plus,
  Send,
  ThumbsUp,
} from "lucide-react";
import type { OpeningListRow } from "@/types/hiring";
import { readable } from "@/lib/config/taxonomy";
import { errorMessage, requestJSON, send, showError } from "@/lib/utils/client";
import {
  EmptyState,
  ErrorBanner,
  PaginationBar,
  SkeletonTable,
  type PaginationInfo,
} from "@/components/common/state-primitives";
import { DuplicateButton } from "./opening-wizard";

const OPENINGS_PAGE_SIZE = 25;

export function OpeningsList() {
  const [offset, setOffset] = useState(0);
  const query = useQuery({
    queryKey: ["openings", offset],
    queryFn: () =>
      requestJSON<{ items: OpeningListRow[]; pagination?: PaginationInfo }>(
        `/api/openings?limit=${OPENINGS_PAGE_SIZE}&offset=${offset}`,
      ),
  });
  const items = query.data?.items ?? [];
  const stats = [
    [
      BriefcaseBusiness,
      "Active openings",
      items.filter((row) => row.status === "active").length,
    ],
    [
      Send,
      "Candidates invited",
      items.reduce((n, row) => n + row.counts.invited, 0),
    ],
    [
      CircleCheck,
      "Interviews completed",
      items.reduce((n, row) => n + row.counts.completed, 0),
    ],
    [
      ThumbsUp,
      "Recommended to advance",
      items.reduce((n, row) => n + row.counts.advance, 0),
    ],
  ] as const;
  return (
    <div className="stack-lg">
      <div className="page-header">
        <div className="stack-sm">
          <h1>Openings</h1>
          <p className="muted">
            Publish AI interviews, invite candidates and review structured
            reports.
          </p>
        </div>
        <Link href="/hiring/openings/new" className="button">
          <Plus size={18} aria-hidden="true" />
          New opening
        </Link>
      </div>
      <div className="grid-4 stagger">
        {stats.map(([Icon, label, n]) => (
          <div key={label} className="card stat">
            <span className="stat-icon">
              <Icon size={19} aria-hidden="true" />
            </span>
            <small>{label}</small>
            <strong className="mono stat-value">{n}</strong>
          </div>
        ))}
      </div>
      {query.isPending ? (
        <SkeletonTable rows={4} cols={6} label="Loading openings…" />
      ) : query.isError ? (
        <ErrorBanner
          message={errorMessage(query.error)}
          onRetry={() => void query.refetch()}
        />
      ) : !items.length ? (
        <EmptyState
          icon={<BriefcaseBusiness size={28} aria-hidden="true" />}
          title="No openings yet"
          description="Select New opening to create your first AI interview, then share the invite link with candidates."
          action={
            <Link href="/hiring/openings/new" className="button">
              <Plus size={16} aria-hidden="true" />
              New opening
            </Link>
          }
        />
      ) : null}
      {query.isPending || query.isError || !items.length ? null : (
        <div className="card scroll">
          <table>
            <thead>
              <tr>
                {[
                  "Opening",
                  "Status",
                  "Invited",
                  "Completed",
                  "Recommended",
                  "Updated",
                  "Actions",
                ].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div className="cluster">
                      <Link href={"/hiring/openings/" + item.id}>
                        {item.title}
                      </Link>
                      {item.locked && (
                        <LockKeyhole size={16} aria-label="Locked" />
                      )}
                    </div>
                  </td>
                  <td>
                    <span
                      className={
                        "badge " + (item.status === "active" ? "accent" : "")
                      }
                    >
                      {readable(item.status)}
                    </span>
                  </td>
                  <td className="mono">{item.counts.invited}</td>
                  <td className="mono">{item.counts.completed}</td>
                  <td className="mono">{item.counts.advance}</td>
                  <td>{new Date(item.updatedAt).toLocaleDateString()}</td>
                  <td>
                    <div className="cluster nowrap">
                      <Link
                        className="button ghost"
                        href={"/hiring/openings/" + item.id}
                      >
                        Open
                      </Link>
                      <DuplicateButton id={item.id} />
                      {item.status === "active" && (
                        <button
                          className="button ghost"
                          onClick={() => {
                            if (
                              confirm(
                                "Close this opening and expire pending invitations?",
                              )
                            )
                              void send(
                                "/api/openings/" + item.id + "/close",
                                "POST",
                              ).then(() => query.refetch(), showError);
                          }}
                        >
                          Close
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <PaginationBar
            pagination={query.data?.pagination}
            onPageChange={setOffset}
            itemLabel="openings"
          />
        </div>
      )}
    </div>
  );
}
