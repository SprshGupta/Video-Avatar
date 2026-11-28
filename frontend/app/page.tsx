"use client";

import { useRouter } from "next/navigation";
import { useIsMobile } from "./lib/useIsMobile";
import BrandLogo from "./components/BrandLogo";

export default function LandingPage() {
  const router = useRouter();
  const start = () => router.push("/verify");
  return (
    <div>
      <Nav onStart={start} />
      <Hero onStart={start} />
      <FlowDiagram />
      <Architecture />
      <Trust />
      <Footer />
    </div>
  );
}

/* ---------------------------------------------------------------- Logo --- */

function Logo() {
  return <BrandLogo size={28} />;
}

/* ----------------------------------------------------------------- Nav --- */

function Nav({ onStart }: { onStart: () => void }) {
  return (
    <header style={s.nav}>
      <div className="container" style={s.navInner}>
        <div style={s.brand}>
          <Logo />
          <span style={s.brandName}>SnapKYC</span>
          <span className="mono" style={s.byline}>
            by Whilter&nbsp;AI
          </span>
        </div>
        <button onClick={onStart}>Start KYC</button>
      </div>
    </header>
  );
}

/* --------------------------------------------------------------- Hero --- */

function Hero({ onStart }: { onStart: () => void }) {
  const isMobile = useIsMobile();
  return (
    <section style={s.hero}>
      <div
        className="container"
        style={{ ...s.heroGrid, ...(isMobile ? { gridTemplateColumns: "1fr", gap: "2.5rem" } : null) }}
      >
        <div style={s.heroCopy}>
          <p className="eyebrow">whilter@kyc ~ $ verify --live</p>
          <h1 style={s.h1}>
            Know Your Customer,
            <br />
            <span style={s.h1Accent}>guided by AI.</span>
          </h1>
          <p style={s.lede}>
            An AI avatar greets each customer, verifies their PAN and Aadhaar, then
            talks through their policy — one friendly live session.
          </p>
          <button onClick={onStart} style={s.bigBtn}>
            Start KYC →
          </button>
        </div>
        <HeroVisual />
      </div>
    </section>
  );
}

function HeroVisual() {
  return (
    <div style={s.frame}>
      <div style={s.frameBar}>
        <span style={{ ...s.dot, background: "#e5382b" }} />
        <span style={{ ...s.dot, background: "#e8a33d" }} />
        <span style={{ ...s.dot, background: "#158a4c" }} />
        <span className="mono" style={s.frameLabel}>
          snapkyc.app/verify
        </span>
      </div>
      <div style={s.frameBody}>
        <div style={s.avatarStage}>
          <span style={s.avatarMark}>AI</span>
          <span style={s.liveTag}>● live</span>
        </div>
        <div style={s.bubble}>
          “Hi Arjun — let&apos;s look at your policy. First, please show me your PAN
          and Aadhaar.”
        </div>
        <div style={s.miniDocs}>
          <span style={s.docChip}>📄 PAN · verified</span>
          <span style={s.docChip}>📄 Aadhaar · masked</span>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------- Flow diagram --- */

function FlowDiagram() {
  const isMobile = useIsMobile();
  const nodes = [
    { icon: "👤", t: "Enter name", d: "Avatar greets you" },
    { icon: "🪪", t: "PAN & Aadhaar", d: "read automatically" },
    { icon: "💬", t: "Discuss policy", d: "Q&A from your doc" },
    { icon: "📸", t: "Quick photo", d: "liveness + match" },
    { icon: "✓", t: "Report", d: "verified & saved" },
  ];
  return (
    <section id="how" style={s.section}>
      <div className="container">
        <p className="eyebrow">How it works</p>
        <h2 style={s.h2}>One guided conversation, start to finish.</h2>
        <div style={{ ...s.flow, ...(isMobile ? { flexDirection: "column" } : null) }}>
          {nodes.map((n, i) => (
            <div key={n.t} style={{ display: "contents" }}>
              <div style={s.flowNode}>
                <span style={s.flowIcon}>{n.icon}</span>
                <span style={s.flowTitle}>{n.t}</span>
                <span style={s.flowDesc}>{n.d}</span>
              </div>
              {i < nodes.length - 1 && (
                <span style={{ ...s.flowArrow, ...(isMobile ? { transform: "rotate(90deg)" } : null) }}>
                  →
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* --------------------------------------------------- Architecture dia --- */

function Architecture() {
  const isMobile = useIsMobile();
  const caps = [
    { c: "var(--magenta)", icon: "🗣️", t: "Conversational avatar", d: "HeyGen face + voice, randomly assigned" },
    { c: "var(--primary)", icon: "🧠", t: "GPT-4o brain", d: "reads the policy, asks & answers" },
    { c: "var(--crimson)", icon: "🪪", t: "Document AI", d: "PAN & Aadhaar read + masked" },
    { c: "var(--amber)", icon: "👁️", t: "Live monitoring", d: "face & eye movement checks" },
  ];
  return (
    <section style={{ ...s.section, background: "var(--cream-soft)" }}>
      <div className="container">
        <p className="eyebrow">Under the hood</p>
        <h2 style={s.h2}>Four systems, one seamless session.</h2>
        <div style={s.archWrap}>
          <div style={s.hub}>
            <span style={s.hubDot} />
            Live KYC session
          </div>
          <div style={s.hubStem} />
          <div style={{ ...s.archGrid, ...(isMobile ? { gridTemplateColumns: "1fr 1fr" } : null) }}>
            {caps.map((cp) => (
              <div key={cp.t} style={s.capCard}>
                <span style={{ ...s.capIcon, background: cp.c }}>{cp.icon}</span>
                <div style={{ minWidth: 0 }}>
                  <div style={s.capTitle}>{cp.t}</div>
                  <div style={s.capDesc}>{cp.d}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------- Trust --- */

function Trust() {
  const items = ["Aadhaar masked", "Keys stay server-side", "Live movement checks", "Encrypted reports"];
  return (
    <div style={s.trust}>
      <div className="container" style={s.trustInner}>
        {items.map((i) => (
          <span key={i} className="mono" style={s.trustItem}>
            <span style={s.trustDot} /> {i}
          </span>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- Footer --- */

function Footer() {
  return (
    <footer style={s.footer}>
      <div className="container" style={s.footerInner}>
        <span style={s.brand}>
          <Logo />
          <span style={s.brandName}>SnapKYC</span>
        </span>
        <span className="mono" style={s.footerNote}>
          © 2026 Whilter AI · Lighter identity verification
        </span>
      </div>
    </footer>
  );
}

/* -------------------------------------------------------------- styles --- */

const s: Record<string, React.CSSProperties> = {
  nav: {
    position: "sticky",
    top: 0,
    zIndex: 40,
    background: "rgba(244,240,230,0.85)",
    backdropFilter: "blur(10px)",
    borderBottom: "1px solid var(--line)",
  },
  navInner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    height: 64,
  },
  brand: { display: "inline-flex", alignItems: "center", gap: "0.55rem" },
  brandName: { fontWeight: 800, fontSize: "1.15rem", letterSpacing: "-0.02em" },
  byline: { fontSize: "0.7rem", color: "var(--ink-faint)" },
  logo: { position: "relative", display: "inline-block", width: 28, height: 18 },
  logoGlow: {
    position: "absolute",
    top: 0,
    left: 0,
    width: 12,
    height: 18,
    borderRadius: 4,
    opacity: 0.85,
    mixBlendMode: "multiply",
  },

  hero: { padding: "4.5rem 0 3.5rem" },
  heroGrid: {
    display: "grid",
    gridTemplateColumns: "1.05fr 0.95fr",
    gap: "3rem",
    alignItems: "center",
  },
  heroCopy: { minWidth: 0 },
  h1: { fontSize: "clamp(2.3rem, 5vw, 3.6rem)", fontWeight: 800, margin: "0.6rem 0 0" },
  h1Accent: { color: "var(--primary)" },
  lede: {
    fontSize: "1.12rem",
    color: "var(--ink-soft)",
    margin: "1.1rem 0 1.8rem",
    maxWidth: 460,
    lineHeight: 1.6,
  },
  bigBtn: {
    padding: "0.9rem 1.8rem",
    fontSize: "1.02rem",
    background: "linear-gradient(135deg, var(--primary), var(--magenta))",
    boxShadow: "0 8px 24px rgba(34,51,230,0.28)",
  },

  frame: {
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: 16,
    overflow: "hidden",
    boxShadow: "var(--shadow-md)",
    minWidth: 0,
  },
  frameBar: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "0.6rem 0.85rem",
    background: "var(--cream-soft)",
    borderBottom: "1px solid var(--line)",
  },
  dot: { width: 10, height: 10, borderRadius: "50%" },
  frameLabel: { marginLeft: "0.6rem", fontSize: "0.72rem", color: "var(--ink-faint)" },
  frameBody: { padding: "1.1rem", display: "flex", flexDirection: "column", gap: "0.9rem" },
  avatarStage: {
    position: "relative",
    aspectRatio: "16 / 9",
    borderRadius: 12,
    background: "linear-gradient(135deg, #1b2a6b, #6a1b57)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  avatarMark: {
    width: 64,
    height: 64,
    borderRadius: 18,
    background: "rgba(255,255,255,0.14)",
    border: "2px solid rgba(255,255,255,0.5)",
    color: "#fff",
    fontWeight: 800,
    fontSize: "1.3rem",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  liveTag: {
    position: "absolute",
    top: 10,
    left: 10,
    fontSize: "0.68rem",
    fontWeight: 700,
    color: "#fff",
    background: "rgba(0,0,0,0.4)",
    padding: "0.15rem 0.5rem",
    borderRadius: 999,
  },
  bubble: {
    background: "var(--cream-soft)",
    border: "1px solid var(--line)",
    borderRadius: "12px 12px 12px 4px",
    padding: "0.7rem 0.85rem",
    fontSize: "0.9rem",
    lineHeight: 1.5,
    color: "var(--ink)",
  },
  miniDocs: { display: "flex", gap: "0.5rem", flexWrap: "wrap" },
  docChip: {
    fontSize: "0.74rem",
    fontWeight: 700,
    color: "var(--success)",
    background: "var(--success-bg)",
    padding: "0.3rem 0.6rem",
    borderRadius: 999,
  },

  section: { padding: "3.5rem 0" },
  h2: { fontSize: "clamp(1.5rem, 3vw, 2.1rem)", fontWeight: 800, margin: "0.4rem 0 2rem" },
  // Flow pipeline diagram
  flow: { display: "flex", alignItems: "stretch", gap: "0.5rem", flexWrap: "wrap" },
  flowNode: {
    flex: 1,
    minWidth: 130,
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    boxShadow: "var(--shadow-sm)",
    padding: "1rem 0.9rem",
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
    textAlign: "center",
    alignItems: "center",
  },
  flowIcon: { fontSize: "1.6rem" },
  flowTitle: { fontWeight: 700, fontSize: "0.95rem" },
  flowDesc: { color: "var(--ink-soft)", fontSize: "0.78rem" },
  flowArrow: {
    display: "flex",
    alignItems: "center",
    color: "var(--primary)",
    fontWeight: 800,
    fontSize: "1.3rem",
  },

  // Architecture (hub + spokes) diagram
  archWrap: { display: "flex", flexDirection: "column", alignItems: "center" },
  hub: {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.5rem",
    background: "var(--ink)",
    color: "#faf7ef",
    fontWeight: 700,
    padding: "0.7rem 1.4rem",
    borderRadius: 999,
    fontSize: "0.95rem",
  },
  hubDot: { width: 9, height: 9, borderRadius: "50%", background: "#5ee08a", boxShadow: "0 0 8px #5ee08a" },
  hubStem: { width: 2, height: 28, background: "var(--line-strong)" },
  archGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(4, 1fr)",
    gap: "1rem",
    width: "100%",
  },
  capCard: {
    display: "flex",
    alignItems: "center",
    gap: "0.7rem",
    background: "var(--surface)",
    border: "1px solid var(--line)",
    borderRadius: "var(--radius-sm)",
    padding: "0.9rem",
    boxShadow: "var(--shadow-sm)",
  },
  capIcon: {
    width: 40,
    height: 40,
    borderRadius: 10,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: "1.2rem",
    flexShrink: 0,
  },
  capTitle: { fontWeight: 700, fontSize: "0.9rem" },
  capDesc: { color: "var(--ink-soft)", fontSize: "0.78rem", lineHeight: 1.4 },

  trust: { borderTop: "1px solid var(--line)", borderBottom: "1px solid var(--line)", background: "var(--cream-soft)" },
  trustInner: {
    display: "flex",
    flexWrap: "wrap",
    gap: "1.5rem 2rem",
    justifyContent: "center",
    padding: "1.1rem 1.5rem",
  },
  trustItem: {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.4rem",
    color: "var(--ink-soft)",
    fontSize: "0.85rem",
  },
  trustDot: { width: 7, height: 7, borderRadius: "50%", background: "var(--success)" },

  footer: { padding: "2rem 0" },
  footerInner: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: "1rem",
  },
  footerNote: { color: "var(--ink-faint)", fontSize: "0.8rem" },
};
