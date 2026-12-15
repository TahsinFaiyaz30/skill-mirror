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
      <div className="dashboard-mirror-strip">
        <div className="cluster" style={{ gap: "12px" }}>
          <ScanEye
            size={20}
            aria-hidden="true"
            style={{ color: "#22c55e", flexShrink: 0 }}
          />
          <div>
            <div className="cluster" style={{ gap: "8px" }}>
              <strong style={{ fontSize: "0.96rem" }}>
                Mirror Lab — Camera Warm-Up
              </strong>
              <span className="small muted">On-device · Free</span>
            </div>
            <p className="muted small" style={{ marginTop: "2px" }}>
              Check posture, eye contact, and hand gestures with live green &amp;
              red signals before starting your interview.
            </p>
          </div>
        </div>
        <Link
          href="/mirror-lab"
          className="button secondary sm"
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
