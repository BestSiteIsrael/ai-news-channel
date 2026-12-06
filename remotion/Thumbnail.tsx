import React from 'react';
import { AbsoluteFill } from 'remotion';
import { Background, MONO, OrbVisual, Pill, SANS } from './components';
import type { ThumbnailProps } from './types';

export const Thumbnail: React.FC<ThumbnailProps> = (p) => {
  const words = p.text.trim().toUpperCase().split(/\s+/);
  const last = words.pop() ?? '';
  // Fit the longest word (plus the highlight padding) inside ~640px so it never runs into the orb.
  const longest = Math.max(...[...words, last].map((w) => w.length), 1);
  const fontSize = Math.min(128, Math.floor(600 / (longest * 0.66)));
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <div style={{ position: 'absolute', right: -40, top: 90 }}>
        <OrbVisual brand={p.brand} size={330} level={0.55} />
      </div>
      <div style={{ position: 'absolute', left: 70, top: 70 }}>
        <Pill color={p.brand.accent} size={22}>{`${p.channelName} · ${p.dateLabel}`}</Pill>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 66,
          top: 170,
          width: 680,
          fontFamily: SANS,
          fontSize,
          fontWeight: 900,
          lineHeight: 0.98,
          letterSpacing: -4,
          color: p.brand.text,
          textTransform: 'uppercase',
          textShadow: '0 6px 30px rgba(0,0,0,.5)',
        }}
      >
        {words.join(' ')}{' '}
        <span style={{ color: p.brand.background, background: p.brand.accent, padding: '0 14px', borderRadius: 10, boxDecorationBreak: 'clone' }}>{last}</span>
      </div>
      <div style={{ position: 'absolute', left: 70, bottom: 56, fontFamily: MONO, fontSize: 26, letterSpacing: 5, color: p.brand.muted }}>AI NEWS · DAILY</div>
    </AbsoluteFill>
  );
};
