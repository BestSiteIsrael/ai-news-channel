import React from 'react';
import { AbsoluteFill, Html5Audio, staticFile, useCurrentFrame } from 'remotion';
import { Background, BrowserShot, Captions, CodeWindow, Host, Pill, ProgressBar, SANS, TextCard, useEnter } from './components';
import type { TipShortProps } from './types';

/**
 * Vertical 9:16 short for YouTube Shorts, TikTok and Reels: hook on top, the real page
 * (zoomed to the tip) in the middle, big word-by-word captions above the app UI zone.
 */
export const TipShort: React.FC<TipShortProps> = (p) => {
  const frame = useCurrentFrame();
  const hook = useEnter(2, 14);
  const v = p.visual;
  const W = 1000;
  const H = 820;
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <Html5Audio src={staticFile(p.audio)} />
      <ProgressBar brand={p.brand} progress={frame / p.durationInFrames} height={10} top />
      <div style={{ position: 'absolute', top: 70, left: 0, right: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 4 }}>
        <Pill color={p.brand.accent} size={26}>
          {p.channelName}
        </Pill>
        <Host brand={p.brand} size={48} levels={p.levels} />
      </div>
      <div
        style={{
          position: 'absolute',
          top: 175,
          left: 60,
          right: 60,
          height: 300,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          fontSize: p.hook.length > 44 ? 70 : 82,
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
      <div style={{ position: 'absolute', top: 500, left: 40 }}>
        {v.kind === 'page' ? (
          <BrowserShot shot={v.shot} brand={p.brand} width={W} height={H} duration={p.durationInFrames} maxZoom={2.8} />
        ) : v.kind === 'code' ? (
          <CodeWindow code={v.code} language={v.language} title={v.title} brand={p.brand} width={W} height={H} duration={p.durationInFrames} />
        ) : (
          <TextCard text={v.text || p.hook} brand={p.brand} width={W} height={H} fontSize={72} />
        )}
      </div>
      <div style={{ position: 'absolute', top: 1350, left: 50, right: 50, height: 230, display: 'flex', alignItems: 'flex-start', justifyContent: 'center' }}>
        <Captions words={p.words} brand={p.brand} fontSize={62} maxChars={26} shadow />
      </div>
    </AbsoluteFill>
  );
};
