"use client";

import Image from "next/image";
import { Play } from "lucide-react";

export function HeroMirrorStage() {
  return (
    <div
      className="hero-reflect"
      aria-label="SkillMirror reflection preview showing live eye contact, voice filler words, and replayable video moments"
    >
      {/* Top split captions aligned directly to the vertical golden seam */}
      <div className="hero-reflect-labels" aria-hidden="true">
        <span className="hero-reflect-left-label">Your answer</span>
        <span className="hero-reflect-right-label">Your reflection</span>
      </div>

      {/* Seamless borderless split-reflection robot artwork */}
      <div className="hero-reflect-visual">
        <Image
          src="/landing/hero-reflection.jpg"
          alt="Stylized android bust split vertically into your spoken answer and its yellow SkillMirror reflection"
          fill
          priority
          sizes="(max-width: 960px) 100vw, 56vw"
          className="hero-reflect-img"
        />

        {/* Animated subtle golden scan sheen over the right reflection half */}
        <div className="hero-reflect-sheen" aria-hidden="true" />

        {/* Desktop leader-line callouts anchored cleanly to the right negative space */}
        <div className="hero-reflect-callouts">
          {/* Eye contact callout */}
          <div className="hero-callout is-eye" data-testid="hero-callout-eye">
            <span className="hero-anchor-dot" aria-hidden="true" />
            <span className="hero-leader-line" aria-hidden="true" />
            <div className="hero-pill">
              <small>Eye contact</small>
              <strong>
                <span className="hero-pill-green-dot" aria-hidden="true" />
                Steady
              </strong>
            </div>
          </div>

          {/* Voice / filler words callout with animated audio waveform */}
          <div
            className="hero-callout is-voice"
            data-testid="hero-callout-voice"
          >
            <span className="hero-anchor-dot" aria-hidden="true" />
            <svg
              className="hero-leader-wave"
              viewBox="0 0 112 24"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M0 12 H28 L33 5 L38 19 L43 3 L48 21 L53 8 L58 15 L63 10 L68 12 H112"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="hero-wave-path"
              />
            </svg>
            <div className="hero-pill">
              <small>Filler words</small>
              <strong>&ldquo;um&rdquo; twice</strong>
            </div>
          </div>

          {/* Bottom replay moment pill */}
          <div
            className="hero-callout is-replay"
            data-testid="hero-callout-replay"
          >
            <div className="hero-replay-pill">
              <span className="hero-replay-btn" aria-hidden="true">
                <Play size={13} fill="currentColor" />
              </span>
              <div>
                <small className="mono">Replay 04:22</small>
                <strong>Explain the tradeoff earlier</strong>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
