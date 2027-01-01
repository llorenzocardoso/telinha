import type { ReactNode } from "react";

export type MascotMood = "normal" | "happy" | "wait" | "error";

const SHELL = "#fafafa";
const SHADE = "#8e8e99";
const SHADOW = "#d3d3d8";
const INK = "#18181b";
const GLOW = "#f4d31f";
const TIP = "#2cc7d6";

const ANTENNAS: Record<MascotMood, [path: string, left: [number, number], right: [number, number]]> = {
  normal: ["M84 54L66 20M116 54L134 20", [65, 18], [135, 18]],
  happy: ["M84 54L66 20M116 54L134 20", [65, 18], [135, 18]],
  wait: ["M84 54L66 20M116 54L134 20", [65, 18], [135, 18]],
  error: ["M84 54Q70 30 46 38M116 54Q128 24 150 22", [44, 40], [152, 21]],
};

const ARMS: Record<MascotMood, string> = {
  normal: "M28 112Q8 118 8 136M172 104Q190 98 190 78",
  happy: "M28 104Q8 92 10 70M172 104Q192 92 190 70",
  wait: "M28 112Q10 122 16 140M172 112Q190 122 184 140",
  error: "M28 112Q10 128 12 150M172 112Q190 128 188 150",
};

const line = { fill: "none", strokeLinecap: "round", strokeLinejoin: "round" } as const;

const FACES: Record<MascotMood, ReactNode> = {
  normal: (
    <>
      <ellipse className="mascot-eye" cx="76" cy="98" rx="8.5" ry="12" fill={GLOW} />
      <ellipse className="mascot-eye" cx="124" cy="98" rx="8.5" ry="12" fill={GLOW} />
      <path d="M86 118Q100 130 114 118" stroke={GLOW} strokeWidth="6" {...line} />
    </>
  ),
  happy: (
    <>
      <path d="M63 104Q74 88 85 104M115 104Q126 88 137 104" stroke={GLOW} strokeWidth="7" {...line} />
      <path d="M82 112H118Q116 134 100 134Q84 134 82 112Z" fill={GLOW} />
    </>
  ),
  wait: (
    <>
      <ellipse className="mascot-eye" cx="80" cy="96" rx="8" ry="11" fill={GLOW} />
      <ellipse className="mascot-eye" cx="132" cy="96" rx="8" ry="11" fill={GLOW} />
      {[84, 100, 116].map((x) => (
        <circle key={x} className="mascot-dot" cx={x} cy="124" r="4.5" fill={GLOW} />
      ))}
    </>
  ),
  error: (
    <>
      <path
        d="M46 84H154M46 132H154"
        stroke={GLOW}
        strokeWidth="3"
        opacity="0.3"
        strokeDasharray="14 7 4 9"
      />
      <path d="M66 90L82 98L66 106M134 90L118 98L134 106" stroke={GLOW} strokeWidth="6" {...line} />
      <path d="M80 124Q87 116 94 124T108 124T120 124" stroke={GLOW} strokeWidth="5" {...line} />
    </>
  ),
};

/**
 * A TV mascote. Aparece em momentos de espera, boas-vindas e erro, nunca sobre uma live.
 * É decorativa: o texto ao lado sempre diz o que está acontecendo.
 */
export function Mascot({ mood = "normal", className = "" }: { mood?: MascotMood; className?: string }) {
  const [antennas, left, right] = ANTENNAS[mood];
  return (
    <svg viewBox="0 0 200 200" aria-hidden="true" className={`mascot ${className}`}>
      <path d={antennas} stroke={SHADE} strokeWidth="7" {...line} />
      <circle cx={left[0]} cy={left[1]} r="9" fill={TIP} />
      <circle cx={right[0]} cy={right[1]} r="9" fill={TIP} />
      <path d={ARMS[mood]} stroke={SHADE} strokeWidth="9" {...line} />
      <path d="M72 158V180H62M128 158V180H138" stroke={SHADE} strokeWidth="9" {...line} />
      <rect x="26" y="50" width="148" height="112" rx="34" fill={SHELL} />
      <path
        d="M26 118V128A34 34 0 0 0 60 162H140A34 34 0 0 0 174 128V118A34 34 0 0 1 140 150H60A34 34 0 0 1 26 118Z"
        fill={SHADOW}
      />
      <rect x="42" y="64" width="116" height="78" rx="20" fill={INK} />
      {FACES[mood]}
    </svg>
  );
}

/** A mesma TV simplificada, para o tamanho de um ícone. */
export function MascotIcon({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 200 200" aria-hidden="true" className={className}>
      <path d="M62 46L44 14M138 46L156 14" stroke={SHELL} strokeWidth="16" strokeLinecap="round" />
      <rect x="10" y="44" width="180" height="142" rx="44" fill={SHELL} />
      <rect x="32" y="66" width="136" height="98" rx="26" fill={INK} />
      <ellipse cx="72" cy="106" rx="13" ry="17" fill={GLOW} />
      <ellipse cx="128" cy="106" rx="13" ry="17" fill={GLOW} />
      <path d="M84 138Q100 152 116 138" stroke={GLOW} strokeWidth="10" {...line} />
    </svg>
  );
}
