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
          borderColor: "rgba(52, 211, 153, 0.25)",
          background:
            "linear-gradient(135deg, rgba(16, 185, 129, 0.08), rgba(15, 23, 42, 0.45))",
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
              background: "rgba(52, 211, 153, 0.14)",
              color: "#34d399",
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
              <span
                className="badge"
                style={{
                  background: "rgba(52, 211, 153, 0.14)",
                  color: "#a7f3d0",
                  borderColor: "rgba(52, 211, 153, 0.3)",
                }}
              >
                On-device • $0 API
              </span>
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
