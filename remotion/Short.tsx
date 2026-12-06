import React from 'react';
import { AbsoluteFill, Html5Audio, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { Background, Captions, HostOrb, MONO, Pill, ProgressBar, SANS, useEnter } from './components';
import type { ShortProps } from './types';

/**
 * Vertical 9:16 video for YouTube Shorts, TikTok and Instagram Reels.
 * Everything sits above y≈1580: the bottom of the screen is covered by app UI on all three platforms.
 */
export const Short: React.FC<ShortProps> = (p) => {
  const frame = useCurrentFrame();
  const hook = useEnter(2, 14);
  const D = p.durationInFrames;
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <Html5Audio src={staticFile(p.audio)} />
      <ProgressBar brand={p.brand} durationInFrames={D} height={10} top />
      <div style={{ position: 'absolute', top: 96, left: 0, right: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
        <Pill color={p.brand.accent} size={26}>{p.channelName}</Pill>
        <div style={{ fontFamily: MONO, fontSize: 24, letterSpacing: 3, color: p.brand.muted }}>{p.sourceLabel}</div>
      </div>
      <div
        style={{
          position: 'absolute',
          top: 250,
          left: 70,
          right: 70,
          height: 300,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          fontFamily: SANS,
          fontSize: p.hook.length > 48 ? 74 : 86,
          fontWeight: 850,
          lineHeight: 1.04,
          letterSpacing: -2,
          color: p.brand.text,
          opacity: hook,
          transform: `scale(${0.92 + hook * 0.08})`,
        }}
      >
        {p.hook}
      </div>
      <div style={{ position: 'absolute', top: 545, left: 0, right: 0, display: 'flex', justifyContent: 'center' }}>
        <HostOrb brand={p.brand} size={190} levels={p.levels} />
      </div>
      <div style={{ position: 'absolute', top: 920, left: 90, right: 90, display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'center' }}>
        {p.keyPoints.map((k, i) => {
          const at = Math.floor((D * 0.6 * (i + 0.5)) / p.keyPoints.length);
          const e = interpolate(frame, [at, at + 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          return (
            <div
              key={i}
              style={{
                opacity: e,
                transform: `translateY(${(1 - e) * 20}px)`,
                fontFamily: SANS,
                fontSize: 40,
                fontWeight: 700,
                color: p.brand.text,
                background: `${p.brand.surface}e6`,
                border: `2px solid ${i % 2 ? p.brand.accent : p.brand.primary}88`,
                borderRadius: 18,
                padding: '14px 26px',
                textAlign: 'center',
              }}
            >
              {k}
            </div>
          );
        })}
      </div>
      <div style={{ position: 'absolute', top: 1290, left: 70, right: 70, height: 280, display: 'flex', alignItems: 'flex-start', justifyContent: 'center' }}>
        <Captions captions={p.captions} brand={p.brand} fontSize={56} maxWidth={940} align="center" />
      </div>
    </AbsoluteFill>
  );
};
