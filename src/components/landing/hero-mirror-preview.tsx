"use client";

import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FileText,
  Play,
  ScanEye,
  Sparkles,
} from "lucide-react";

type ScenarioId = "claim" | "followup" | "delivery";

type Scenario = {
  id: ScenarioId;
  tabLabel: string;
  badge: string;
  claimLabel: string;
  claimText: string;
  probeLabel: string;
  probeText: string;
  verifiedLabel: string;
  verifiedScore: string;
  verifiedNote: string;
  gapLabel: string;
  gapText: string;
  clipTimestamp: string;
  metrics: readonly { label: string; value: string; tone?: "good" | "warn" }[];
};

const SCENARIOS: readonly Scenario[] = [
  {
    id: "claim",
    tabLabel: "CV vs. Proof",
    badge: "Technical verification",
    claimLabel: "Surface claim on CV",
    claimText:
      "“Designed high-throughput PostgreSQL APIs and reduced query latency by 60%.”",
    probeLabel: "Live adaptive follow-up (L4)",
    probeText:
      "“Which index type did you pick for that hot join, and how did write amplification behave under peak load?”",
    verifiedLabel: "Verified ceiling",
    verifiedScore: "Level 4 / 5",
    verifiedNote:
      "Explained composite B-tree selectivity and EXPLAIN ANALYZE plan shifts accurately.",
    gapLabel: "Specific gap caught",
    gapText:
      "Skipped lock contention during concurrent index builds — practice CONCURRENTLY trade-offs.",
    clipTimestamp: "04:18",
    metrics: [
      { label: "Rubric score", value: "84 / 100", tone: "good" },
      { label: "Skill ceiling", value: "L4 · Strong", tone: "good" },
      { label: "Follow-ups", value: "2 probed" },
    ],
  },
  {
    id: "followup",
    tabLabel: "Adaptive Depth",
    badge: "Elo difficulty ladder",
    claimLabel: "Initial spoken answer",
    claimText:
      "“We used Redis caching in front of our database so pages loaded faster for students.”",
    probeLabel: "Vague answer detected → deeper probe",
    probeText:
      "“What happened when two requests missed cache simultaneously for a popular project page?”",
    verifiedLabel: "Recovered after probe",
    verifiedScore: "Level 3 / 5",
    verifiedNote:
      "Named cache stampede risks and proposed TTL jitter, though missed single-flight locking.",
    gapLabel: "Actionable drill",
    gapText:
      "Quantify hit-rate and invalidation path in your first 30 seconds before being prompted.",
    clipTimestamp: "07:42",
    metrics: [
      { label: "Difficulty shift", value: "L2 → L4", tone: "good" },
      { label: "Specificity", value: "Needs numbers", tone: "warn" },
      { label: "Evidence", value: "Word-aligned" },
    ],
  },
  {
    id: "delivery",
    tabLabel: "Voice & Presence",
    badge: "On-device Mirror Lab",
    claimLabel: "What you assume you look like",
    claimText:
      "“I stayed confident and maintained eye contact throughout my architecture walkthrough.”",
    probeLabel: "Measured on-device (0 API cost)",
    probeText:
      "Camera gaze drifted to bottom-left notes for 4.2 s while explaining system trade-offs.",
    verifiedLabel: "Delivery signal",
    verifiedScore: "148 wpm",
    verifiedNote:
      "Steady speaking cadence and upright posture across 91% of the answer window.",
    gapLabel: "Moment to fix",
    gapText:
      "Re-anchor gaze at the camera lens when delivering your final recommendation.",
    clipTimestamp: "11:05",
    metrics: [
      { label: "Eye contact", value: "88% aligned", tone: "good" },
      { label: "Filler words", value: "3 / min", tone: "good" },
      { label: "Posture", value: "Level", tone: "good" },
    ],
  },
] as const;

export function HeroMirrorPreview() {
  const [activeId, setActiveId] = useState<ScenarioId>("claim");
  const active = SCENARIOS.find((s) => s.id === activeId) ?? SCENARIOS[0];

  return (
    <div
      className="hero-mirror"
      aria-label="Interactive SkillMirror evidence preview"
    >
      <div className="hero-mirror-head">
        <div className="hero-mirror-title">
          <Sparkles size={14} aria-hidden="true" />
          <span>Skill Mirror · Claim vs. Proof</span>
        </div>
        <span className="hero-mirror-badge">{active.badge}</span>
      </div>

      <div
        className="hero-mirror-tabs"
        role="tablist"
        aria-label="Preview scenarios"
      >
        {SCENARIOS.map((scenario) => {
          const selected = scenario.id === active.id;
          return (
            <button
              key={scenario.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={
                "hero-mirror-tab" + (selected ? " is-active" : "")
              }
              onClick={() => setActiveId(scenario.id)}
            >
              {scenario.tabLabel}
            </button>
          );
        })}
      </div>

      <div className="hero-mirror-body" role="tabpanel">
        {/* Surface claim */}
        <div className="hero-mirror-panel is-claim">
          <div className="hero-mirror-label">
            <FileText size={13} aria-hidden="true" />
            <span>{active.claimLabel}</span>
          </div>
          <p>{active.claimText}</p>
        </div>

        {/* Adaptive probe */}
        <div className="hero-mirror-panel is-probe">
          <div className="hero-mirror-label">
            <ScanEye size={13} aria-hidden="true" />
            <span>{active.probeLabel}</span>
          </div>
          <p>{active.probeText}</p>
        </div>

        {/* Verified proof + exact gap */}
        <div className="hero-mirror-split">
          <div className="hero-mirror-proof">
            <div className="hero-mirror-proof-top">
              <span className="hero-mirror-label is-good">
                <CheckCircle2 size={13} aria-hidden="true" />
                {active.verifiedLabel}
              </span>
              <strong className="mono">{active.verifiedScore}</strong>
            </div>
            <p>{active.verifiedNote}</p>
          </div>

          <div className="hero-mirror-gap">
            <div className="hero-mirror-proof-top">
              <span className="hero-mirror-label is-warn">
                <AlertCircle size={13} aria-hidden="true" />
                {active.gapLabel}
              </span>
              <span className="hero-mirror-clip mono">
                <Play size={10} aria-hidden="true" />
                {active.clipTimestamp}
              </span>
            </div>
            <p>{active.gapText}</p>
          </div>
        </div>

        {/* Concise metric strip */}
        <dl className="hero-mirror-metrics">
          {active.metrics.map((metric) => (
            <div key={metric.label}>
              <dt>{metric.label}</dt>
              <dd
                className={
                  "mono" +
                  (metric.tone === "good"
                    ? " is-good"
                    : metric.tone === "warn"
                      ? " is-warn"
                      : "")
                }
              >
                {metric.value}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="hero-mirror-foot">
        <Clock size={12} aria-hidden="true" />
        <span>Every score links directly to your recorded video moment.</span>
      </div>
    </div>
  );
}
