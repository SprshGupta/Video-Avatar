/**
 * SnapKYC brand mark — a gradient badge with camera "scan" corner brackets and
 * a verified checkmark: snap + KYC. Self-contained inline SVG (no assets).
 */
export default function BrandLogo({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      style={{ display: "block", flexShrink: 0 }}
    >
      <defs>
        <linearGradient id="snapkyc-grad" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop stopColor="#2233e6" />
          <stop offset="0.55" stopColor="#7b1fa2" />
          <stop offset="1" stopColor="#e6319b" />
        </linearGradient>
      </defs>
      {/* badge */}
      <rect x="1.5" y="1.5" width="29" height="29" rx="8.5" fill="url(#snapkyc-grad)" />
      {/* camera / scan corner brackets */}
      <g stroke="rgba(255,255,255,0.6)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.5 7.5 H7.5 V10.5" />
        <path d="M21.5 24.5 H24.5 V21.5" />
      </g>
      {/* verified check */}
      <path
        d="M9.5 16.4 L14 20.8 L22.6 11.4"
        stroke="#ffffff"
        strokeWidth="2.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
