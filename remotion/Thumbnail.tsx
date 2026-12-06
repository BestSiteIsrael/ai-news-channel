import React from 'react';
import { AbsoluteFill } from 'remotion';
import { Background, BrowserShot, MONO, OrbVisual, Pill, SANS } from './components';
import type { ThumbnailProps } from './types';

export const Thumbnail: React.FC<ThumbnailProps> = (p) => {
  const words = p.text.trim().toUpperCase().split(/\s+/);
  const last = words.pop() ?? '';
  const longest = Math.max(...[...words, last].map((w) => w.length), 1);
  const textW = p.shot ? 560 : 760;
  const fontSize = Math.min(112, Math.floor((textW - 40) / (longest * 0.66)));
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      {p.shot ? (
        <div style={{ position: 'absolute', right: -30, top: 70, transform: 'rotate(-3deg)' }}>
          <BrowserShot shot={p.shot} brand={p.brand} width={700} height={560} duration={90} maxZoom={1.9} still />
        </div>
      ) : (
        <div style={{ position: 'absolute', right: -20, top: 110 }}>
          <OrbVisual brand={p.brand} size={330} level={0.55} />
        </div>
      )}
      <div style={{ position: 'absolute', left: 60, top: 56 }}>
        <Pill color={p.brand.accent} size={20}>
          {p.channelName}
        </Pill>
      </div>
      <div style={{ position: 'absolute', left: 58, top: 140, width: textW, fontSize, fontWeight: 900, lineHeight: 0.98, letterSpacing: -3, color: p.brand.text, textShadow: '0 6px 30px rgba(0,0,0,.6)' }}>
        {words.join(' ')}{' '}
        <span style={{ color: p.brand.background, background: p.brand.accent, padding: '0 12px', borderRadius: 10, boxDecorationBreak: 'clone' }}>{last}</span>
      </div>
      <div style={{ position: 'absolute', left: 62, bottom: 50, fontFamily: MONO, fontSize: 26, letterSpacing: 4, color: p.brand.muted, textTransform: 'uppercase' }}>
        {p.topic.slice(0, 32)} · How to use it
      </div>
    </AbsoluteFill>
  );
};
