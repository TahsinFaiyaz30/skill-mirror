"use client";

import type { ReactNode } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";

export type PaginationInfo = {
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

export function SkeletonList({
  rows = 4,
  label = "Loading…",
}: {
  rows?: number;
  label?: string;
}) {
  return (
    <div
      className="stack-xs"
      role="status"
      aria-label={label}
      style={{ borderTop: "1px solid var(--border)" }}
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="between"
          style={{
            padding: "14px 0",
            gap: "16px",
            borderBottom: "1px solid var(--border)",
          }}
          aria-hidden="true"
        >
          <div className="stack-xs" style={{ flex: 1 }}>
            <div
              className="state-skeleton-block"
              style={{ height: "14px", width: i % 2 === 0 ? "44%" : "36%" }}
            />
            <div
              className="state-skeleton-block"
              style={{ height: "11px", width: "26%" }}
            />
          </div>
          <div
            className="state-skeleton-block"
            style={{ height: "28px", width: "86px", borderRadius: "999px" }}
          />
        </div>
      ))}
    </div>
  );
}

export function SkeletonTable({
  rows = 4,
  cols = 5,
  label = "Loading…",
}: {
  rows?: number;
  cols?: number;
  label?: string;
}) {
  return (
    <div
      className="stack-xs"
      role="status"
      aria-label={label}
      style={{ borderTop: "1px solid var(--border)" }}
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <div
          key={rowIdx}
          style={{
            display: "grid",
            gridTemplateColumns: `2fr repeat(${Math.max(1, cols - 1)}, minmax(0, 1fr))`,
            gap: "14px",
            paddingBlock: "10px",
            borderBottom:
              rowIdx < rows - 1 ? "1px solid var(--border)" : undefined,
          }}
          aria-hidden="true"
        >
          {Array.from({ length: cols }).map((__, colIdx) => (
            <div
              key={colIdx}
              className="state-skeleton-block"
              style={{
                height: "13px",
                width: colIdx === 0 ? "72%" : "58%",
              }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="state-error-banner" role="alert">
      <div className="cluster" style={{ gap: "10px" }}>
        <AlertTriangle
          size={17}
          aria-hidden="true"
          style={{ color: "var(--danger-text)", flexShrink: 0 }}
        />
        <span className="danger">{message}</span>
      </div>
      {onRetry && (
        <button
          type="button"
          className="button secondary sm"
          onClick={onRetry}
        >
          <RefreshCw size={14} aria-hidden="true" />
          Retry
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="stack center empty-state">
      {icon && <span className="empty-icon">{icon}</span>}
      <h2>{title}</h2>
      <p className="muted" style={{ maxWidth: "460px" }}>
        {description}
      </p>
      {action}
    </div>
  );
}

export function PaginationBar({
  pagination,
  onPageChange,
  itemLabel = "items",
}: {
  pagination?: PaginationInfo;
  onPageChange: (nextOffset: number) => void;
  itemLabel?: string;
}) {
  if (!pagination || pagination.total <= pagination.limit) return null;
  const start = pagination.offset + 1;
  const end = Math.min(pagination.offset + pagination.limit, pagination.total);
  const canPrev = pagination.offset > 0;
  const canNext = pagination.hasMore;

  return (
    <nav className="pagination-bar" aria-label={`Pagination for ${itemLabel}`}>
      <span>
        Showing{" "}
        <strong className="mono">
          {start}–{end}
        </strong>{" "}
        of <strong className="mono">{pagination.total}</strong> {itemLabel}
      </span>
      <div className="cluster" style={{ gap: "8px" }}>
        <button
          type="button"
          className="button secondary sm"
          disabled={!canPrev}
          onClick={() =>
            onPageChange(Math.max(0, pagination.offset - pagination.limit))
          }
        >
          <ChevronLeft size={15} aria-hidden="true" />
          Previous
        </button>
        <button
          type="button"
          className="button secondary sm"
          disabled={!canNext}
          onClick={() => onPageChange(pagination.offset + pagination.limit)}
        >
          Next
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
