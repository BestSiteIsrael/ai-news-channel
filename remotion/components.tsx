import React from 'react';
import { AbsoluteFill, Easing, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import Prism from 'prismjs';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-typescript';
import type { Brand, PageShot, WordT } from './types';

export const SANS = "'Inter Variable', Inter, system-ui, sans-serif";
export const MONO = "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace";

const ease = Easing.bezier(0.33, 0, 0.15, 1);

export const Background: React.FC<{ brand: Brand }> = ({ brand }) => {
  const frame = useCurrentFrame();
  const t = frame / 30;
  const x1 = 20 + Math.sin(t * 0.17) * 10;
  const y1 = 20 + Math.cos(t * 0.13) * 8;
  const x2 = 80 + Math.cos(t * 0.15) * 10;
  const y2 = 80 + Math.sin(t * 0.19) * 8;
  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(ellipse 50% 45% at ${x1}% ${y1}%, ${brand.primary}33, transparent 70%),
                     radial-gradient(ellipse 50% 45% at ${x2}% ${y2}%, ${brand.accent}22, transparent 70%), ${brand.background}`,
      }}
    />
  );
};

/** The channel's host mark: a glowing orb whose bars move with the voice. */
export const OrbVisual: React.FC<{ brand: Brand; size: number; level: number }> = ({ brand, size, level }) => {
  const frame = useCurrentFrame();
  const r = size / 2;
  return (
    <svg width={size * 1.5} height={size * 1.5} viewBox={`${-r * 1.5} ${-r * 1.5} ${size * 1.5} ${size * 1.5}`}>
      <defs>
        <radialGradient id="orbCore" cx="38%" cy="35%" r="70%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity={0.95} />
          <stop offset="22%" stopColor={brand.accent} />
          <stop offset="70%" stopColor={brand.primary} />
          <stop offset="100%" stopColor={brand.background} />
        </radialGradient>
      </defs>
      {[0, 1].map((i) => {
        const phase = (frame / 45 + i / 2) % 1;
        return (
          <circle key={i} r={r * (1.02 + phase * 0.45 + level * 0.08)} fill="none" stroke={i ? brand.accent : brand.primary} strokeWidth={size * 0.02} opacity={(1 - phase) * (0.2 + level * 0.6)} />
        );
      })}
      <circle r={r * (0.9 + level * 0.06)} fill="url(#orbCore)" />
      {Array.from({ length: 7 }).map((_, i) => {
        const wob = Math.abs(Math.sin(frame / 4 + i * 1.3));
        const h = r * 0.14 + r * 0.5 * level * (0.35 + wob * 0.65);
        return <rect key={i} x={(i - 3) * r * 0.16 - r * 0.045} y={-h / 2} width={r * 0.09} height={h} rx={r * 0.045} fill="#fff" opacity={0.9} />;
      })}
    </svg>
  );
};

export const Host: React.FC<{ brand: Brand; size: number; levels: number[] }> = ({ brand, size, levels }) => {
  const frame = useCurrentFrame();
  return <OrbVisual brand={brand} size={size} level={levels[Math.min(levels.length - 1, frame)] ?? 0} />;
};

export const Pill: React.FC<{ children: React.ReactNode; color: string; size: number; filled?: boolean }> = ({ children, color, size, filled }) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      fontFamily: MONO,
      fontSize: size,
      fontWeight: 700,
      letterSpacing: size * 0.1,
      textTransform: 'uppercase',
      color: filled ? '#060912' : color,
      background: filled ? color : `${color}18`,
      border: `${Math.max(1, size * 0.08)}px solid ${color}77`,
      borderRadius: size * 0.45,
      padding: `${size * 0.4}px ${size * 0.85}px`,
      whiteSpace: 'nowrap',
    }}
  >
    {children}
  </div>
);

export const useEnter = (delay = 0, damping = 18) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: frame - delay, fps, config: { damping, mass: 0.7 } });
};

export const ProgressBar: React.FC<{ brand: Brand; progress: number; height: number; top?: boolean }> = ({ brand, progress, height, top }) => (
  <div style={{ position: 'absolute', left: 0, right: 0, [top ? 'top' : 'bottom']: 0, height, background: `${brand.text}12` }}>
    <div style={{ width: `${Math.min(1, progress) * 100}%`, height: '100%', background: `linear-gradient(90deg, ${brand.primary}, ${brand.accent})` }} />
  </div>
);

/** Groups timed words into short caption lines, breaking at sentence ends. */
export function captionChunks(words: WordT[], maxChars: number): WordT[][] {
  const chunks: WordT[][] = [];
  let cur: WordT[] = [];
  let len = 0;
  for (const w of words) {
    if (cur.length && (len + w.w.length + 1 > maxChars || /[.!?]$/.test(cur[cur.length - 1].w))) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(w);
    len += w.w.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** Word-by-word captions driven by the real timing of the voice. */
export const Captions: React.FC<{ words: WordT[]; brand: Brand; fontSize: number; maxChars: number; align?: 'left' | 'center'; shadow?: boolean }> = ({
  words,
  brand,
  fontSize,
  maxChars,
  align = 'center',
  shadow,
}) => {
  const frame = useCurrentFrame();
  const chunks = React.useMemo(() => captionChunks(words, maxChars), [words, maxChars]);
  const cur = chunks.find((c, i) => frame >= c[0].s - 2 && frame < (chunks[i + 1]?.[0].s ?? c[c.length - 1].e + 20) - 2);
  if (!cur) return null;
  return (
    <div style={{ fontFamily: SANS, fontSize, fontWeight: 750, lineHeight: 1.22, textAlign: align, textShadow: shadow ? '0 3px 14px rgba(0,0,0,.85)' : undefined }}>
      {cur.map((w, i) => {
        const active = frame >= w.s && frame < w.e + 2;
        const spoken = frame >= w.s;
        return (
          <span key={i} style={{ color: active ? brand.accent : spoken ? brand.text : `${brand.text}66` }}>
            {w.w}{' '}
          </span>
        );
      })}
    </div>
  );
};

/**
 * A browser window showing a real screenshot. The camera glides to the focus box,
 * zooms in and spotlights it; without a focus it scrolls slowly down the page.
 */
export const BrowserShot: React.FC<{ shot: PageShot; brand: Brand; width: number; height: number; duration: number; maxZoom?: number; still?: boolean }> = ({
  shot,
  brand,
  width,
  height,
  duration,
  maxZoom = 2.1,
  still,
}) => {
  const current = useCurrentFrame();
  const frame = still ? 60 : current;
  const barH = Math.round(Math.max(44, height * 0.06));
  const vw = width;
  const vh = height - barH;
  const base = vw / shot.width;
  const imgH = shot.height * base;

  let scale = 1;
  let ty = 0;
  let tx = 0;
  const f = shot.focus;
  if (f) {
    const zx = (vw * 0.82) / (f.w * base);
    const zy = (vh * 0.4) / (f.h * base);
    const target = Math.max(1, Math.min(maxZoom, zx, zy));
    const cx = (f.x + f.w / 2) * base;
    const cy = (f.y + f.h / 2) * base;
    const clampY = (y: number, z: number) => Math.max(Math.min(y, 0), Math.min(0, -(imgH * z - vh)));
    const clampX = (x: number, z: number) => Math.max(Math.min(x, 0), -(vw * z - vw));
    const startY = clampY(-(cy - vh * 0.72), 1);
    const endY = clampY(-(cy * target - vh / 2), target);
    const endX = clampX(-(cx * target - vw / 2), target);
    const p = interpolate(frame, [6, 42], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });
    const drift = interpolate(frame, [42, Math.max(43, duration)], [0, 0.035], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
    scale = 1 + (target - 1) * p + drift;
    ty = startY + (endY - startY) * p - cy * drift;
    tx = endX * p - cx * drift;
  } else {
    const maxScroll = Math.max(0, Math.min(imgH - vh, 1300 * base));
    ty = -interpolate(frame, [15, Math.max(16, duration - 10)], [0, maxScroll], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
      easing: Easing.inOut(Easing.quad),
    });
  }
  const spot = f ? interpolate(frame, [38, 52], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 0;
  let urlText = shot.url;
  try {
    const u = new URL(shot.url);
    urlText = u.hostname.replace(/^www\./, '') + (u.pathname.length > 1 ? u.pathname : '');
  } catch {
    /* keep raw */
  }
  const pad = 6;
  return (
    <div style={{ width, height, borderRadius: 18, overflow: 'hidden', background: '#fff', boxShadow: `0 30px 80px rgba(0,0,0,.55), 0 0 0 1px ${brand.text}22` }}>
      <div style={{ height: barH, background: '#E9ECF2', display: 'flex', alignItems: 'center', gap: barH * 0.22, padding: `0 ${barH * 0.4}px` }}>
        {['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
          <div key={c} style={{ width: barH * 0.26, height: barH * 0.26, borderRadius: '50%', background: c, flexShrink: 0 }} />
        ))}
        <div
          style={{
            marginLeft: barH * 0.3,
            flex: 1,
            height: barH * 0.58,
            borderRadius: barH * 0.3,
            background: '#fff',
            display: 'flex',
            alignItems: 'center',
            padding: `0 ${barH * 0.35}px`,
            fontFamily: SANS,
            fontSize: barH * 0.34,
            color: '#3A4150',
            overflow: 'hidden',
            whiteSpace: 'nowrap',
          }}
        >
          {urlText}
        </div>
      </div>
      <div style={{ position: 'relative', width: vw, height: vh, overflow: 'hidden', background: '#fff' }}>
        <div style={{ position: 'absolute', left: 0, top: 0, transformOrigin: '0 0', transform: `translate(${tx}px, ${ty}px) scale(${scale})` }}>
          <Img src={staticFile(shot.file)} style={{ width: vw, height: imgH, display: 'block' }} />
          {f ? (
            <div
              style={{
                position: 'absolute',
                left: f.x * base - pad,
                top: f.y * base - pad,
                width: f.w * base + pad * 2,
                height: f.h * base + pad * 2,
                borderRadius: 8,
                border: `${3 / scale}px solid ${brand.accent}`,
                boxShadow: `0 0 0 9999px rgba(6,9,18,${0.32 * spot}), 0 0 ${24 / scale}px ${brand.accent}`,
                opacity: spot,
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};

/** Code editor / terminal window; lines appear as the narration goes. */
export const CodeWindow: React.FC<{ code: string; language: string; title?: string; brand: Brand; width: number; height: number; duration: number }> = ({
  code,
  language,
  title,
  brand,
  width,
  height,
  duration,
}) => {
  const frame = useCurrentFrame();
  const lang = Prism.languages[language] ? language : ['shell', 'sh', 'zsh', 'console'].includes(language) ? 'bash' : 'javascript';
  const lines = code.replace(/\t/g, '  ').split('\n').slice(0, 16);
  const shown = Math.ceil(interpolate(frame, [8, Math.max(20, duration * 0.55)], [0, lines.length], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }));
  const longest = Math.max(...lines.map((l) => l.length), 20);
  const fontSize = Math.max(16, Math.min(44, Math.floor((width - 160) / (longest * 0.62)), Math.floor((height - 130) / (lines.length * 1.55))));
  // Fit the window to the code (centred in the space) instead of a mostly empty pane.
  const boxH = Math.min(height, Math.max(Math.round(height * 0.42), 56 + 56 + lines.length * fontSize * 1.55));
  const fileName = title || (lang === 'bash' ? 'Terminal' : `example.${lang === 'python' ? 'py' : lang === 'json' ? 'json' : 'js'}`);
  return (
    <div style={{ width, height, display: 'flex', alignItems: 'center' }}>
    <div style={{ width, height: boxH, borderRadius: 18, overflow: 'hidden', background: '#0D1117', boxShadow: `0 30px 80px rgba(0,0,0,.55), 0 0 0 1px ${brand.text}22` }}>
      <div style={{ height: 56, background: '#161B22', display: 'flex', alignItems: 'center', gap: 12, padding: '0 22px' }}>
        {['#FF5F57', '#FEBC2E', '#28C840'].map((c) => (
          <div key={c} style={{ width: 14, height: 14, borderRadius: '50%', background: c }} />
        ))}
        <div style={{ marginLeft: 16, fontFamily: MONO, fontSize: 20, color: '#8B949E' }}>{fileName}</div>
      </div>
      <pre style={{ margin: 0, padding: '28px 36px', fontFamily: MONO, fontSize, lineHeight: 1.55, color: '#E6EDF3', whiteSpace: 'pre' }}>
        {lines.map((l, i) => (
          <div key={i} style={{ opacity: i < shown ? 1 : 0, display: 'flex' }}>
            <span style={{ color: '#484F58', width: fontSize * 2.2, flexShrink: 0 }}>{lang === 'bash' ? '$' : i + 1}</span>
            <span className="code" dangerouslySetInnerHTML={{ __html: Prism.highlight(l || ' ', Prism.languages[lang], lang) }} />
          </div>
        ))}
      </pre>
      <style>{`.code .token.comment{color:#8B949E}.code .token.string{color:#A5D6FF}.code .token.keyword,.code .token.function{color:#FF7B72}
      .code .token.number,.code .token.boolean{color:#79C0FF}.code .token.operator,.code .token.punctuation{color:#C9D1D9}.code .token.class-name,.code .token.builtin{color:#FFA657}
      .code .token.property{color:#7EE787}.code .token.parameter,.code .token.variable{color:#D2A8FF}`}</style>
    </div>
    </div>
  );
};

export const BulletsCard: React.FC<{ bullets: string[]; brand: Brand; duration: number; width: number; fontSize: number; title?: string }> = ({
  bullets,
  brand,
  duration,
  width,
  fontSize,
  title,
}) => {
  const frame = useCurrentFrame();
  return (
    <div style={{ width, padding: fontSize * 1.1, borderRadius: 22, background: `${brand.surface}f2`, border: `1px solid ${brand.text}1f`, boxShadow: '0 24px 60px rgba(0,0,0,.5)' }}>
      {title ? (
        <div style={{ fontFamily: MONO, fontSize: fontSize * 0.55, letterSpacing: 4, color: brand.accent, fontWeight: 700, marginBottom: fontSize * 0.6, textTransform: 'uppercase' }}>{title}</div>
      ) : null}
      {bullets.map((b, i) => {
        const at = Math.floor((duration * 0.7 * (i + 0.4)) / bullets.length);
        const e = interpolate(frame, [at, at + 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
        return (
          <div key={i} style={{ display: 'flex', gap: fontSize * 0.5, alignItems: 'flex-start', marginTop: i ? fontSize * 0.55 : 0, opacity: e, transform: `translateX(${(1 - e) * 24}px)` }}>
            <div style={{ fontFamily: MONO, fontSize: fontSize * 0.55, fontWeight: 700, color: brand.background, background: brand.accent, borderRadius: 8, padding: '4px 10px', marginTop: fontSize * 0.12 }}>
              {String(i + 1).padStart(2, '0')}
            </div>
            <div style={{ fontFamily: SANS, fontSize, fontWeight: 650, color: brand.text, lineHeight: 1.25 }}>{b}</div>
          </div>
        );
      })}
    </div>
  );
};

/** Big centered card when no page or code fits the scene. */
export const TextCard: React.FC<{ text: string; brand: Brand; width: number; height: number; fontSize: number }> = ({ text, brand, width, height, fontSize }) => {
  const e = useEnter(4);
  return (
    <div style={{ width, height, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: fontSize, textAlign: 'center' }}>
      <div style={{ fontFamily: SANS, fontSize, fontWeight: 850, lineHeight: 1.08, letterSpacing: -1.5, color: brand.text, opacity: e, transform: `scale(${0.94 + e * 0.06})` }}>{text}</div>
    </div>
  );
};
