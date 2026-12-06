import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type { Brand, Caption } from './types';

export const SANS = "'Inter Variable', Inter, system-ui, sans-serif";
export const MONO = "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace";

/** Slow-moving gradient field + faint grid. Gives motion without stock footage. */
export const Background: React.FC<{ brand: Brand }> = ({ brand }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const t = frame / 30;
  const x1 = 25 + Math.sin(t * 0.21) * 12;
  const y1 = 30 + Math.cos(t * 0.17) * 10;
  const x2 = 75 + Math.cos(t * 0.19) * 12;
  const y2 = 70 + Math.sin(t * 0.23) * 10;
  const grid = Math.round(Math.min(width, height) / 14);
  return (
    <AbsoluteFill style={{ backgroundColor: brand.background, overflow: 'hidden' }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse 55% 50% at ${x1}% ${y1}%, ${brand.primary}38, transparent 70%),
                       radial-gradient(ellipse 50% 45% at ${x2}% ${y2}%, ${brand.accent}2a, transparent 70%)`,
        }}
      />
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(${brand.text}0b 1px, transparent 1px), linear-gradient(90deg, ${brand.text}0b 1px, transparent 1px)`,
          backgroundSize: `${grid}px ${grid}px`,
          backgroundPosition: `${(frame * 0.4) % grid}px ${(frame * 0.25) % grid}px`,
          maskImage: 'radial-gradient(ellipse 80% 80% at 50% 50%, black 30%, transparent 100%)',
        }}
      />
    </AbsoluteFill>
  );
};

/** The AI host: a glowing orb whose rings breathe with the narration (levels are precomputed per frame). */
export const HostOrb: React.FC<{ brand: Brand; size: number; levels: number[]; label?: string }> = ({ levels, ...rest }) => {
  const frame = useCurrentFrame();
  const level = levels[Math.min(levels.length - 1, Math.max(0, frame))] ?? 0;
  return <OrbVisual {...rest} level={level} />;
};

export const OrbVisual: React.FC<{ brand: Brand; size: number; level: number; label?: string }> = ({ brand, size, level, label }) => {
  const frame = useCurrentFrame();
  const idle = (Math.sin(frame / 18) + 1) / 2;
  const r = size / 2;
  const rings = [0, 1, 2];
  return (
    <div style={{ width: size * 1.8, height: size * 1.8, position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <svg width={size * 1.8} height={size * 1.8} viewBox={`${-r * 1.8} ${-r * 1.8} ${size * 1.8} ${size * 1.8}`} style={{ position: 'absolute', inset: 0 }}>
        <defs>
          <radialGradient id="orbCore" cx="38%" cy="35%" r="70%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity={0.95} />
            <stop offset="22%" stopColor={brand.accent} />
            <stop offset="70%" stopColor={brand.primary} />
            <stop offset="100%" stopColor={brand.background} />
          </radialGradient>
          <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation={size * 0.06} />
          </filter>
        </defs>
        {rings.map((i) => {
          const phase = ((frame / 45 + i / 3) % 1);
          const rr = r * (1.05 + phase * 0.65 + level * 0.12);
          return <circle key={i} r={rr} fill="none" stroke={i % 2 ? brand.accent : brand.primary} strokeWidth={size * 0.012} opacity={(1 - phase) * (0.25 + level * 0.6)} />;
        })}
        <circle r={r * (0.98 + level * 0.1 + idle * 0.02)} fill={brand.primary} opacity={0.35 + level * 0.4} filter="url(#glow)" />
        <circle r={r * (0.9 + level * 0.06)} fill="url(#orbCore)" />
        {/* Equaliser arc inside the orb */}
        {Array.from({ length: 9 }).map((_, i) => {
          const wobble = Math.abs(Math.sin(frame / 4 + i * 1.3));
          const h = r * 0.12 + r * 0.42 * level * (0.35 + wobble * 0.65);
          const x = (i - 4) * r * 0.13;
          return <rect key={i} x={x - r * 0.035} y={-h / 2} width={r * 0.07} height={h} rx={r * 0.035} fill="#ffffff" opacity={0.85} />;
        })}
      </svg>
      {label ? (
        <div style={{ position: 'absolute', bottom: -size * 0.05, fontFamily: MONO, fontSize: size * 0.085, letterSpacing: size * 0.012, color: brand.muted }}>{label}</div>
      ) : null}
    </div>
  );
};

/** Sentence captions with a karaoke-style word sweep. */
export const Captions: React.FC<{ captions: Caption[]; brand: Brand; fontSize: number; maxWidth: number; align?: 'left' | 'center' }> = ({
  captions,
  brand,
  fontSize,
  maxWidth,
  align = 'left',
}) => {
  const frame = useCurrentFrame();
  const cur = captions.find((c) => frame >= c.startFrame && frame < c.endFrame + 6) ?? null;
  if (!cur) return null;
  const words = cur.text.split(' ');
  const total = cur.text.length;
  const progress = interpolate(frame, [cur.startFrame, cur.endFrame], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const appear = interpolate(frame - cur.startFrame, [0, 5], [0, 1], { extrapolateRight: 'clamp' });
  let acc = 0;
  return (
    <div style={{ maxWidth, fontFamily: SANS, fontSize, fontWeight: 650, lineHeight: 1.28, textAlign: align, opacity: appear, transform: `translateY(${(1 - appear) * 10}px)` }}>
      {words.map((w, i) => {
        const startFrac = acc / total;
        acc += w.length + 1;
        const spoken = progress >= startFrac;
        return (
          <span key={i} style={{ color: spoken ? brand.text : `${brand.text}59` }}>
            {w}{' '}
          </span>
        );
      })}
    </div>
  );
};

export const Pill: React.FC<{ children: React.ReactNode; color: string; size: number; filled?: boolean }> = ({ children, color, size, filled }) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: size * 0.5,
      fontFamily: MONO,
      fontSize: size,
      fontWeight: 600,
      letterSpacing: size * 0.12,
      textTransform: 'uppercase',
      color: filled ? '#060912' : color,
      background: filled ? color : `${color}14`,
      border: `${Math.max(1, size * 0.08)}px solid ${color}66`,
      borderRadius: size * 0.5,
      padding: `${size * 0.45}px ${size * 0.9}px`,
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

export const ProgressBar: React.FC<{ brand: Brand; durationInFrames: number; height: number; top?: boolean }> = ({ brand, durationInFrames, height, top }) => {
  const frame = useCurrentFrame();
  const p = Math.min(1, frame / Math.max(1, durationInFrames - 1));
  return (
    <div style={{ position: 'absolute', left: 0, right: 0, [top ? 'top' : 'bottom']: 0, height, background: `${brand.text}10` }}>
      <div style={{ width: `${p * 100}%`, height: '100%', background: `linear-gradient(90deg, ${brand.primary}, ${brand.accent})` }} />
    </div>
  );
};
