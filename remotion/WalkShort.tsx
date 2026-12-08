import React from 'react';
import { AbsoluteFill, Html5Audio, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { Background, Captions, Pill, ProgressBar, SANS, useEnter } from './components';
import type { WalkShortProps } from './types';
import { FPS } from './types';
import { RecView } from './Walkthrough';

/** Vertical short: the same screen recording, cropped to a square that follows the action. */
export const WalkShort: React.FC<WalkShortProps> = (p) => {
  const frame = useCurrentFrame();
  const head = useEnter(0);
  const end = interpolate(frame, [p.durationInFrames - 75, p.durationInFrames - 60], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const SIZE = 1000;
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <Html5Audio src={staticFile(p.audio)} />
      <div style={{ position: 'absolute', top: 110, left: 60, right: 60, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 26 }}>
        <Pill color={p.brand.accent} size={26}>
          {p.channelName}
        </Pill>
        <div style={{ fontSize: 66, fontWeight: 850, color: p.brand.text, textAlign: 'center', lineHeight: 1.08, letterSpacing: -1.5, opacity: head, transform: `translateY(${(1 - head) * 24}px)` }}>{p.hook}</div>
      </div>
      <div style={{ position: 'absolute', left: 40, top: 470, width: SIZE, height: SIZE, borderRadius: 28, overflow: 'hidden', boxShadow: '0 30px 80px rgba(0,0,0,.6), 0 0 0 1px rgba(255,255,255,.1)' }}>
        <RecView clip={p.clip} duration={p.durationInFrames / FPS} brand={p.brand} outW={SIZE} view={{ w: 1080, h: 1080 }} zoomBoost={1.1} />
      </div>
      <div style={{ position: 'absolute', left: 60, right: 60, top: 1510, height: 230, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Captions words={p.words} brand={p.brand} fontSize={60} maxChars={28} />
      </div>
      <div style={{ position: 'absolute', bottom: 70, left: 0, right: 0, display: 'flex', justifyContent: 'center', opacity: end }}>
        <Pill color={p.brand.accent} size={30} filled>
          Full tutorial on the channel
        </Pill>
      </div>
      <ProgressBar brand={p.brand} progress={frame / p.durationInFrames} height={8} top />
    </AbsoluteFill>
  );
};
