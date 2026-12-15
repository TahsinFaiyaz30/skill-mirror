import { Play } from "lucide-react";

/*
 * The hero artwork: a candidate answers, their voice crosses the mirror, and
 * the same voice lines draw their reflection. Everything is computed once when
 * the module loads and rendered as plain SVG, so no client code is shipped.
 */
type Point = readonly [x: number, y: number];

// The candidate's profile, facing right. The reflection reuses it, flipped.
const PROFILE =
  "M234 104C243 95 243 80 230 71C210 57 186 53 160 54C96 56 42 106 34 190C28 244 40 284 62 322C78 348 90 366 88 392C86 418 64 430 30 443C-22 462 -58 486 -74 530L-80 620L300 620C298 540 280 466 238 442C208 425 194 406 196 380C198 362 208 352 226 352C246 353 262 350 266 336C269 324 266 316 265 308C265 303 269 299 271 294C273 288 270 283 261 280C268 277 274 273 272 267C270 261 265 256 267 250C276 248 286 244 285 235C282 222 266 206 258 190C254 182 257 174 256 162C254 138 246 118 234 104Z";
const VIEW_BOX = "-92 10 880 704";
const MIRROR = 350; // x of the mirror line
const MOUTH: Point = [275, 280];
const ROWS = 104;
const ROW_GAP = 5.35;
// Pairs of brighter lines that run into the notes: gaze, fillers, key moment.
const NOTED = new Set([27, 28, 45, 46, 74, 75]);

const round = (value: number) => Math.round(value * 10) / 10;

function flatten(path: string): Point[] {
  const points: Point[] = [];
  let [x, y] = [0, 0];
  for (const [, command, args] of path.matchAll(/([MCL])([^MCLZ]*)/g)) {
    const n = args.trim().split(/\s+/).map(Number);
    if (command === "C")
      for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        const u = 1 - t;
        const at = (from: number, axis: 0 | 1) =>
          u ** 3 * from +
          3 * u * u * t * n[axis] +
          3 * u * t * t * n[axis + 2] +
          t ** 3 * n[axis + 4];
        points.push([at(x, 0), at(y, 1)]);
      }
    else points.push([n[0], n[1]]);
    [x, y] = n.slice(-2);
  }
  return points;
}
const outline = flatten(PROFILE);

// Leftmost and rightmost x of the profile at a given height.
function span(y: number): Point | null {
  const hits: number[] = [];
  outline.forEach(([x1, y1], index) => {
    const [x2, y2] = outline[(index + 1) % outline.length];
    if (y1 > y !== y2 > y) hits.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
  });
  return hits.length ? [Math.min(...hits), Math.max(...hits)] : null;
}

// How far the form stands out at a point, so the lines bend around the head.
function relief(x: number, y: number) {
  const dome = (cx: number, cy: number, rx: number, ry: number) =>
    Math.sqrt(Math.max(0, 1 - ((x - cx) / rx) ** 2 - ((y - cy) / ry) ** 2));
  return Math.max(
    dome(150, 205, 136, 170) * 30,
    dome(140, 400, 74, 90) * 15,
    dome(130, 590, 240, 170) * 34,
    dome(236, 232, 52, 44) * 34,
  );
}

// Each line follows the form and ripples with the voice near the face.
function lineY(row: number, x: number) {
  const y = 52 + row * ROW_GAP;
  const nearFace = Math.exp(-((x - 222) ** 2) / 4200);
  const ripple =
    Math.sin(x * 0.16 + row * 1.9) * Math.sin(x * 0.043 + row * 0.8);
  return (
    y +
    14 -
    relief(x, y) * 0.62 +
    ripple * (NOTED.has(row) ? 4.6 : 2.4) * nearFace
  );
}

const reflection = { fine: "", strong: "", noted: "" };
for (let row = 0; row < ROWS; row++) {
  const y = 52 + row * ROW_GAP;
  const spans = [-14, -7, 0, 7, 14].flatMap((offset) => span(y + offset) ?? []);
  if (!spans.length) continue;
  const start = Math.floor(Math.min(...spans)) - 4;
  const end = Math.ceil(Math.max(...spans)) + 4;
  let last = round(lineY(row, start));
  let path = "M" + start + " " + last + "l";
  for (let x = start + 5; x <= end; x += 5) {
    const next = round(lineY(row, x));
    path += "5 " + round(next - last) + " ";
    last = next;
  }
  reflection[NOTED.has(row) ? "noted" : row % 3 ? "fine" : "strong"] +=
    path.trim();
}

// The voice fans out from the mouth; each strand lands on one reflected line.
const voice = { plain: "", noted: "" };
for (let row = 8; row < 60; row++) {
  let x = 258;
  for (let pass = 0; pass < 5; pass++) x = span(lineY(row, x))?.[1] ?? x;
  const y = round(lineY(row, x));
  if (y < 106 || y > 346) continue;
  voice[NOTED.has(row) ? "noted" : "plain"] +=
    `M${MOUTH.join(" ")}C352 280 340 ${y} ${round(MIRROR * 2 - x + 2)} ${y}`;
}

const stop = (color: string, opacity = 1) => ({
  stopColor: "var(--vr-" + color + ")",
  stopOpacity: opacity,
});

function Candidate() {
  return (
    <svg viewBox={VIEW_BOX}>
      <defs>
        <clipPath id="vr-profile">
          <path d={PROFILE} />
        </clipPath>
        <linearGradient id="vr-face">
          <stop offset="0.3" style={stop("face-back")} />
          <stop offset="0.74" style={stop("face-mid")} />
          <stop offset="1" style={stop("face-front")} />
        </linearGradient>
        <linearGradient id="vr-hair">
          <stop offset="0" style={stop("hair-back")} />
          <stop offset="1" style={stop("hair-front")} />
        </linearGradient>
        <linearGradient id="vr-coat">
          <stop offset="0" style={stop("coat-back")} />
          <stop offset="1" style={stop("coat-front")} />
        </linearGradient>
      </defs>
      <g clipPath="url(#vr-profile)" strokeLinecap="round">
        <path d={PROFILE} fill="url(#vr-face)" />
        <path
          d="M176 340C206 352 236 356 262 346C250 356 220 354 200 362C190 372 192 392 194 404C180 386 172 362 176 340Z"
          fill="var(--vr-shade)"
        />
        <path
          d="M86 398C112 446 176 462 210 418C224 434 262 450 280 500L310 640H-100V470C-20 452 60 432 86 398Z"
          fill="url(#vr-coat)"
        />
        <path
          d="M98 414C126 450 176 456 208 418L222 470L206 560L176 500L150 470Z"
          fill="var(--vr-shirt)"
        />
        <path
          d="M86 398L150 470L196 560L222 640H120C100 560 70 470 66 414Z"
          fill="var(--vr-lapel-back)"
        />
        <path
          d="M210 418L236 446L246 500L222 520L232 540L214 640H206L210 520Z"
          fill="var(--vr-lapel-front)"
        />
        <path
          d="M244 112C232 124 214 130 200 134C186 140 186 158 180 178C176 194 170 206 160 204C146 190 126 196 126 216C126 232 136 240 138 252C138 284 124 306 108 330C100 344 92 356 86 372C40 330 0 260 20 170C40 60 120 30 180 40C230 44 260 80 244 112Z"
          fill="url(#vr-hair)"
        />
        <g fill="none" stroke="var(--vr-ink)">
          <path
            d="M150 210c-12-8-24 1-21 17 2 12 9 17 11 27 2 8 11 10 15 2"
            stroke="var(--vr-ear)"
            strokeWidth="3.4"
          />
          <path d="M222 186q15-9 28-4" strokeWidth="5.5" />
          <path d="M231 202q11-9 24-3" strokeWidth="3.4" />
          <path
            d="M262 279c-8 1-14-1-19-4"
            stroke="var(--vr-lip)"
            strokeWidth="2.6"
          />
        </g>
        <ellipse cx="247" cy="203.5" rx="3.8" ry="5" fill="var(--vr-ink)" />
      </g>
      <path d={PROFILE} fill="none" stroke="var(--vr-edge)" strokeWidth="1.5" />
    </svg>
  );
}

function Reflection() {
  return (
    <svg className="vr-drawn" viewBox={VIEW_BOX}>
      <defs>
        <clipPath id="vr-mirrored">
          <path d={PROFILE} />
        </clipPath>
        <linearGradient
          id="vr-line"
          gradientUnits="userSpaceOnUse"
          x1="-60"
          x2="290"
          y1="0"
          y2="0"
        >
          <stop offset="0" style={stop("line", 0.16)} />
          <stop offset="0.8" style={stop("line")} />
        </linearGradient>
        <linearGradient
          id="vr-voice"
          gradientUnits="userSpaceOnUse"
          x1={MOUTH[0]}
          x2="430"
          y1="0"
          y2="0"
        >
          <stop offset="0" style={stop("voice")} />
          <stop offset="0.42" style={stop("voice", 0.8)} />
          <stop offset="0.6" style={stop("line", 0.85)} />
          <stop offset="1" style={stop("line")} />
        </linearGradient>
        <linearGradient id="vr-mirror" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" style={stop("line", 0)} />
          <stop offset="0.2" style={stop("line")} />
          <stop offset="0.75" style={stop("line")} />
          <stop offset="1" style={stop("line", 0)} />
        </linearGradient>
      </defs>
      <g
        transform={`translate(${MIRROR * 2} 0) scale(-1 1)`}
        fill="none"
        strokeLinejoin="round"
      >
        <g clipPath="url(#vr-mirrored)">
          <path d={reflection.fine} stroke="url(#vr-line)" strokeWidth="1.35" />
          <path
            d={reflection.strong}
            stroke="url(#vr-line)"
            strokeWidth="1.95"
          />
          <path
            d={reflection.noted}
            stroke="var(--vr-noted)"
            strokeWidth="2.3"
          />
        </g>
        <path
          d={PROFILE}
          stroke="url(#vr-line)"
          strokeOpacity="0.75"
          strokeWidth="1.5"
        />
      </g>
      <g fill="none" strokeLinecap="round">
        <path d={voice.plain} stroke="url(#vr-voice)" strokeWidth="1.15" />
        <path d={voice.noted} stroke="var(--vr-noted)" strokeWidth="2" />
      </g>
      <rect
        x={MIRROR - 1}
        y="28"
        width="2"
        height="640"
        fill="url(#vr-mirror)"
      />
    </svg>
  );
}

export function VoiceReflection() {
  return (
    <div className="lp-stage" aria-hidden="true">
      <div className="vr-art">
        <Candidate />
        <Reflection />
      </div>
      <span className="vr-side you">Your answer</span>
      <span className="vr-side mirrored">Your reflection</span>
      <div className="vr-note gaze">
        <span>
          Eye contact
          <b>Steady</b>
        </span>
      </div>
      <div className="vr-note fillers">
        <span>
          Filler words
          <b>“um” twice</b>
        </span>
      </div>
      <div className="vr-note moment">
        <i>
          <Play size={14} fill="currentColor" />
        </i>
        <span>
          Replay 04:22
          <b>Explain the tradeoff earlier</b>
        </span>
      </div>
    </div>
  );
}
