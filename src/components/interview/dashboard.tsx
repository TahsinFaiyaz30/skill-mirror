"use client";
import Link from "next/link";
import { ScanEye, ArrowRight } from "lucide-react";
import { NewInterview } from "./new-interview";
import { ProcessingStatusBanner } from "./processing-status-banner";

// The dashboard shows any active background report processing status cards at
// the top (updated live via Supabase Realtime + polling), a Practice-only
// Mirror Lab presence warm-up entry, and the Interview Studio below.
export function Dashboard({
  firstName,
  userId = null,
}: {
  firstName: string;
  userId?: string | null;
}) {
  return (
    <>
      <ProcessingStatusBanner userId={userId} />
      <div
        className="card between"
        style={{
          padding: "14px 18px",
          marginBottom: "18px",
          gap: "14px",
          flexWrap: "wrap",
          borderColor: "var(--border-strong)",
          background: "var(--surface)",
        }}
      >
        <div className="cluster" style={{ gap: "12px" }}>
          <span
            aria-hidden="true"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: "36px",
              height: "36px",
              borderRadius: "10px",
              background: "var(--surface-2)",
              border: "1px solid var(--border-strong)",
              color: "var(--success-text)",
              flexShrink: 0,
            }}
          >
            <ScanEye size={18} />
          </span>
          <div>
            <div className="cluster" style={{ gap: "8px" }}>
              <strong style={{ fontSize: "0.95rem" }}>
                Mirror Lab — Presence Studio
              </strong>
              <span className="badge success">On-device • $0 API</span>
            </div>
            <p className="muted small" style={{ marginTop: "2px" }}>
              Warm up eye contact, posture, and calm delivery with 30–60s
              drills and save your 3-second camera calibration before starting.
            </p>
          </div>
        </div>
        <Link
          href="/mirror-lab"
          className="button secondary"
          style={{ whiteSpace: "nowrap" }}
        >
          Open Mirror Lab
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      </div>
      <NewInterview firstName={firstName} />
    </>
  );
}
