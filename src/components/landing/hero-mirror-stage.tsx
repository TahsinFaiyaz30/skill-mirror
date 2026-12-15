"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { Award, Check, Play } from "lucide-react";

type LensMode = "speak" | "mirror" | "replay";

const MODES: readonly {
  id: LensMode;
  step: string;
  label: string;
  caption: string;
}[] = [
  {
    id: "speak",
    step: "01",
    label: "Speak naturally",
    caption:
      "Answer real interview questions out loud — just like the real day.",
  },
  {
    id: "mirror",
    step: "02",
    label: "Green & red cues",
    caption:
      "See instant green signals for good posture and red cues when your eyes dart too fast.",
  },
  {
    id: "replay",
    step: "03",
    label: "Replay key moments",
    caption:
      "Jump straight to the exact seconds to improve and walk in calm and ready.",
  },
] as const;

export function HeroMirrorStage() {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    const id = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % MODES.length);
    }, 4500);
    return () => window.clearInterval(id);
  }, [paused]);

  const active = MODES[index] ?? MODES[0];

  return (
    <div
      className="lens-stage"
      aria-label="Interactive SkillMirror visual overview"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      {/* Open, card-free optical mirror aperture floating directly on the canvas */}
      <div className={`lens-aperture is-${active.id}`} role="tabpanel">
        {/* Soft ambient radial glow (no card) */}
        <div className="lens-glow" aria-hidden="true" />

        {/* Real photorealistic candidate portrait cropped cleanly into the circular lens */}
        <div className="lens-photo-wrap">
          <Image
            src="/landing/mirror-candidate.jpg"
            alt="Candidate practicing an interview on camera"
            fill
            priority
            sizes="(max-width: 640px) 260px, 340px"
            className="lens-photo"
          />
          <div className="lens-photo-vignette" aria-hidden="true" />
          {/* Gentle live vision scan sheen in mirror mode */}
          {active.id === "mirror" && (
            <div className="lens-scan-line" aria-hidden="true" />
          )}
        </div>

        {/* Concentric optical rings + subtle realistic CV overlay (aligned to real portrait) */}
        <svg
          className="lens-svg"
          viewBox="0 0 360 360"
          fill="none"
          aria-hidden="true"
        >
          {/* Outer hairline measurement ring */}
          <circle
            cx="180"
            cy="180"
            r="164"
            stroke="currentColor"
            strokeOpacity="0.16"
            strokeWidth="1"
            strokeDasharray="3 7"
            className="lens-ring-spin"
          />
          {/* Mid breathing mirror ring */}
          <circle
            cx="180"
            cy="180"
            r="146"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="1.2"
            className="lens-ring-breathe"
          />
          {/* Inner aperture edge ring */}
          <circle
            cx="180"
            cy="180"
            r="134"
            className="lens-ring-accent"
            strokeWidth="2"
          />

          {/* 4 sleek viewfinder corner arcs */}
          <path
            d="M 54 108 A 144 144 0 0 1 108 54"
            className="lens-bracket"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M 252 54 A 144 144 0 0 1 306 108"
            className="lens-bracket"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M 306 252 A 144 144 0 0 1 252 306"
            className="lens-bracket"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M 108 306 A 144 144 0 0 1 54 252"
            className="lens-bracket"
            strokeWidth="2.2"
            strokeLinecap="round"
          />

          {/* Live subtle computer-vision guides aligned to the real portrait in Mirror mode */}
          <g
            className={
              "lens-cv-overlay" + (active.id === "mirror" ? " is-visible" : "")
            }
          >
            {/* Subtle eye-focus reticles over candidate's eyes */}
            <circle
              cx="157"
              cy="146"
              r="9"
              stroke="rgba(34, 197, 94, 0.9)"
              strokeWidth="1.5"
              fill="rgba(34, 197, 94, 0.1)"
            />
            <circle
              cx="199"
              cy="146"
              r="9"
              stroke="rgba(34, 197, 94, 0.9)"
              strokeWidth="1.5"
              fill="rgba(34, 197, 94, 0.1)"
            />
            {/* Dashed vertical alignment hairline */}
            <line
              x1="180"
              y1="196"
              x2="180"
              y2="254"
              stroke="rgba(74, 222, 128, 0.55)"
              strokeWidth="1.25"
              strokeDasharray="4 4"
            />
            {/* Level green shoulder bar across candidate's real shoulders */}
            <line
              x1="96"
              y1="242"
              x2="264"
              y2="242"
              stroke="rgba(34, 197, 94, 0.92)"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <circle
              cx="104"
              cy="242"
              r="4"
              fill="#22c55e"
              stroke="#0f172a"
              strokeWidth="1.5"
            />
            <circle
              cx="256"
              cy="242"
              r="4"
              fill="#22c55e"
              stroke="#0f172a"
              strokeWidth="1.5"
            />
          </g>

          {/* Top camera-lens target dot */}
          <circle cx="180" cy="46" r="4.5" className="lens-target-dot" />
        </svg>

        {/* Bottom dynamic status pill inside the open aperture */}
        {active.id === "speak" && (
          <div className="lens-center-pill" key="speak">
            <div className="lens-mini-wave" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
            <span>Listening to your answer…</span>
          </div>
        )}

        {active.id === "mirror" && (
          <div className="lens-center-pill is-points" key="mirror">
            <Award size={14} aria-hidden="true" />
            <strong className="mono">+45 pts</strong>
            <span>live practice score</span>
          </div>
        )}

        {active.id === "replay" && (
          <div className="lens-center-pill is-replay" key="replay">
            <span className="lens-play-dot" aria-hidden="true">
              <Play size={10} fill="currentColor" />
            </span>
            <strong className="mono">01:24</strong>
            <span>86 / 100 · Clear &amp; steady</span>
          </div>
        )}

        {/* Lightweight floating signal callouts (NO heavy card boxes!) */}
        <div className="lens-callout is-top-right is-green">
          <span className="lens-dot" aria-hidden="true" />
          <span>
            {active.id === "speak"
              ? "Natural pace"
              : active.id === "mirror"
                ? "Good posture · +5"
                : "Strong answer"}
          </span>
        </div>

        <div
          className={
            "lens-callout is-bottom-left " +
            (active.id === "mirror" ? "is-red" : "is-green")
          }
        >
          <span className="lens-dot" aria-hidden="true" />
          <span>
            {active.id === "speak"
              ? "Smart follow-ups"
              : active.id === "mirror"
                ? "Eyes moving fast · −5"
                : "Steady eye contact"}
          </span>
        </div>

        <div className="lens-callout is-bottom-right is-accent">
          <Check size={12} strokeWidth={3} aria-hidden="true" />
          <span>
            {active.id === "speak"
              ? "Private practice"
              : active.id === "mirror"
                ? "Calm hands · +5"
                : "Video clip ready"}
          </span>
        </div>
      </div>

      {/* Clean single-line caption + open hairline step scrubber (no box!) */}
      <p className="lens-caption">{active.caption}</p>

      <div
        className="lens-scrubber"
        role="tablist"
        aria-label="How SkillMirror works"
      >
        {MODES.map((mode, idx) => {
          const selected = idx === index;
          return (
            <button
              key={mode.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={"lens-step" + (selected ? " is-active" : "")}
              onClick={() => {
                setIndex(idx);
                setPaused(true);
              }}
            >
              <span className="mono">{mode.step}</span>
              <span>{mode.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
