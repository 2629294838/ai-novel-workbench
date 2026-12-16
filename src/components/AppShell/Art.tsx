// 复用工作台原型中的线描图标和书封。所有图形随应用离线加载。
const paths = {
  book: "M12 6Q7 2 2 5v15q5-3 10 0 5-3 10 0V5q-5-3-10 1v14",
  chat: "M20 12v6a2 2 0 0 1-2 2H9l-6 2V7q0-3 3-3h5M16 1q.8 5 6 6-5 .7-6 6-1-5-6-6 5-1 6-6ZM7 15h6",
  edit: "m15 5 4 4m-16 12 5-1L22 6l-4-4L4 16zM12 21h9",
  map: "M4 4h6v5H4zM14 15h6v5h-6zM10 6h6a3 3 0 0 1 0 6H7a3 3 0 0 0 0 6h7",
  users: "M15 21v-2q0-4-6-4t-6 4v2M5 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M16 4q6 4 0 7m1 4q5 1 4 6",
  file: "M4 3h11l5 5v13H4zM14 3v6h6M8 13h8M8 17h6",
  library: "M3 3h4v18H3zM10 3h3v18h-3zM16 4l3-1 4 17-3 1z",
  settings:
    "M3 6h9m5 0h4M3 18h3m5 0h10M12 6a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M6 18a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0",
  folder: "M2 5h8l2 3h10v13H2zM2 11h20",
  audit: "M9 5H5v16h14V5h-4M9 3h6v4H9zm-1 11 3 3 5-6",
  panel: "M3 4h18v16H3zM9 4v16M15 10l-2 2 2 2",
  check: "M4 12l5 5L20 6",
  plus: "M12 4v16M4 12h16",
  down: "m6 9 6 6 6-6",
  next: "m9 5 7 7-7 7",
  prev: "m15 5-7 7 7 7",
  locate: "M12 1v5m0 12v5M1 12h5m12 0h5M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M10 12h4",
  focus: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
  close: "m5 5 14 14M5 19 19 5",
  undo: "M3 10h12q7 0 5 7-1 3-7 3M8 5l-5 5 5 5",
  clock: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m9-5v6l4 2",
  spark: "M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9Zm9-3v6m-3-3h6",
  pin: "m16 2 6 6-4 1-5 6-1 4-7-7 4-1 6-5zM3 21l5-5",
  menu: "M3 5h18M3 12h18M3 19h18",
  refresh: "M4 7a9 9 0 1 1-1 8M4 2v6h6",
  arrow: "M3 12h18m-7-7 7 7-7 7",
  upload: "M4 15v6h16v-6m-8 1V2m-6 6 6-6 6 6",
  eye: "M2 12q10-15 20 0-10 15-20 0ZM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
};

export type SymbolName = keyof typeof paths;
export function Icon({ name, size = 17 }: { name: SymbolName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Coast() {
  return (
    <svg viewBox="0 0 260 175" preserveAspectRatio="none" aria-hidden="true">
      <path fill="#577d80" d="M0 68 29 79 51 76 89 98 130 91 164 103 177 112 0 129Z" />
      <path fill="#345d65" d="M0 82 41 95 58 90 101 111 146 113 0 127Z" />
      <path fill="#92aca5" d="M0 116H260V175H0z" />
      <path fill="#faddae" d="M186 59 63 89 188 65Z" opacity=".52" />
      <circle cx="215" cy="40" r="17" fill="#f4c789" />
      <g fill="#f5e3c9">
        <path d="M182 111 187 68H202L207 111Z" />
        <path d="M188 54h14v11h-14z" />
      </g>
      <path fill="#b75f45" d="M184 89h20l1 10h-22zm-1-36 12-10 12 10Z" />
      <path
        fill="#1b373f"
        d="M195 39h1v8h-1zM182 64h25v4h-25zm7-10h2v10h-2zm10 0h2v10h-2zm-6 18h4v7h-4zm0 27h5v12h-5z"
      />
      <path fill="#24444a" d="M260 87 228 105 210 103 204 109 173 106 154 114 137 116 124 127 172 132 260 133Z" />
      <path fill="#47737a" d="M0 133q40 8 95-1t165 1v42H0z" />
      <path fill="#1c3e49" d="M0 108 27 116 49 130 86 145 152 153 83 158 45 167 0 166Z" />
      <path
        fill="none"
        stroke="#e5d9b7"
        strokeWidth="1.6"
        d="M82 122h38m-71-3h24m-13 10h42m-8 9h32m-3 6h45m-36-7h21m16 19h66m-94 9h36m29-22h43M82 171h49"
      />
      <path
        fill="none"
        stroke="#e1ceab"
        strokeWidth="1.6"
        d="M124 35q5 1 8 5 3-7 11-9m-4 17q6-1 8 3 3-6 8-6M86 64q3-2 7 2 3-5 8-5"
      />
    </svg>
  );
}
export function Brand() {
  return (
    <svg width="27" height="29" viewBox="0 0 28 30" fill="none" aria-hidden="true">
      <path
        d="M3 7v17l10 4V11L3 7Zm22 3v14l-10 4V13l10-3Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path fill="currentColor" d="M17 0q1 6 7 6-6 1-7 7-1-6-7-7 6-1 7-6Z" />
    </svg>
  );
}
export function Stamp({ number }: { number?: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 148 84" fill="none" stroke="currentColor" strokeWidth="1.15">
      <circle cx="105" cy="42" r="37" />
      <circle cx="105" cy="42" r="33" strokeDasharray="1.5 1.4" />
      <path d="M72 31h66M72 53h66" />
      <text x="105" y="26" fill="currentColor" textAnchor="middle" stroke="none" fontSize="11" letterSpacing="2">
        灿 梦
      </text>
      <text
        x="105"
        y="46"
        fill="currentColor"
        textAnchor="middle"
        stroke="none"
        fontFamily="Georgia"
        fontSize="12"
      >
        {number ? "NO. " + String(number).padStart(2, "0") : "DRAFT"}
      </text>
      <text x="105" y="66" fill="currentColor" textAnchor="middle" stroke="none" fontSize="10" letterSpacing="2">
        创作手记
      </text>
      {[30, 36, 42, 48, 54].map((y) => (
        <path key={y} d={"M2 " + y + "q12-8 24 0t24 0 24 0"} />
      ))}
    </svg>
  );
}
