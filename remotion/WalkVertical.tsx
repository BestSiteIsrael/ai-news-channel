import React from 'react';
import { AbsoluteFill, Html5Audio, interpolate, Series, staticFile, useCurrentFrame } from 'remotion';
import { Background, Captions, Pill, ProgressBar, SANS, useEnter } from './components';
import { bodyFrames, withSegments } from './segments';
import type { VerticalProps, WalkScene } from './types';
import { FPS } from './types';
import { RecView } from './Walkthrough';

/**
 * 1080x1920 cut of the same edit: the full tutorial for Instagram/TikTok, or a short (a subset of
 * scenes) for Shorts/Reels. Same audio, same time map, same cues as the landscape video; only the
 * framing differs: the camera shows a 940x1080 window of the recording that follows the action, so
 * buttons and text stay readable on a phone.
 */
export const V = {
  W: 1080,
  H: 1920,
  /** Screen box on the canvas. */
  screen: { x: 30, y: 300, w: 1020, h: 1172 },
  /** Recording pixels visible at zoom 1 (same aspect as the screen box). */
  view: { w: 940, h: 1080 },
  captions: { top: 1500, height: 300 },
  /**
   * Phone-size readability: UI text of a 1600x900 (CSS) page is ~22 px tall at zoom 1.3, about 8 pt on
   * a phone. Resting at 1.55 and zooming actions 20 % further keeps labels at ~26-40 px (export gate: >= 24).
   */
  zoomBoost: 1.2,
  restZoom: 1.55,
};

const VScene: React.FC<{ scene: WalkScene; p: VerticalProps; offset: number; total: number }> = ({ scene, p, offset, total }) => {
  const frame = useCurrentFrame();
  const dur = scene.durationInFrames / FPS;
  const chip = useEnter(4);
  const fade = interpolate(frame, [0, 6], [0, 1], { extrapolateRight: 'clamp' });
  const v = scene.visual;
  return (
    <AbsoluteFill style={{ opacity: fade }}>
      {!p.headline ? (
        <div style={{ position: 'absolute', top: 150, left: 50, right: 50, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 18, opacity: chip }}>
          {scene.label ? (
            <Pill color={p.brand.accent} size={30} filled>
              {scene.label}
            </Pill>
          ) : null}
          <div style={{ fontFamily: SANS, fontSize: 48, fontWeight: 800, color: p.brand.text, letterSpacing: -1, lineHeight: 1.1, textAlign: 'center' }}>{scene.title}</div>
        </div>
      ) : null}
      <div
        style={{
          position: 'absolute',
          left: V.screen.x,
          top: V.screen.y,
          width: V.screen.w,
          height: V.screen.h,
          borderRadius: 26,
          overflow: 'hidden',
          boxShadow: '0 30px 80px rgba(0,0,0,.6), 0 0 0 1px rgba(255,255,255,.1)',
          background: '#fff',
        }}
      >
        {v.kind === 'rec' ? <RecView clip={v.clip} duration={dur} brand={p.brand} outW={V.screen.w} view={V.view} zoomBoost={V.zoomBoost} restZoom={V.restZoom} /> : null}
        {v.kind === 'card' ? (
          <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', padding: 70, background: `linear-gradient(160deg, ${p.brand.surface}, ${p.brand.background})` }}>
            <div style={{ fontFamily: SANS, fontSize: 92, fontWeight: 850, color: p.brand.text, textAlign: 'center', lineHeight: 1.05, letterSpacing: -2 }}>{v.text}</div>
            {v.sub ? <div style={{ fontFamily: SANS, fontSize: 44, color: p.brand.muted, marginTop: 30, textAlign: 'center' }}>{v.sub}</div> : null}
          </AbsoluteFill>
        ) : null}
        {p.headline && scene.label ? (
          <div style={{ position: 'absolute', left: 22, top: 22, display: 'flex', alignItems: 'center', gap: 12, opacity: chip }}>
            <Pill color={p.brand.accent} size={26} filled>
              {scene.label}
            </Pill>
            <div style={{ fontFamily: SANS, fontSize: 34, fontWeight: 750, color: '#fff', background: 'rgba(8,12,22,.8)', padding: '8px 16px', borderRadius: 12 }}>{scene.title}</div>
          </div>
        ) : null}
      </div>
      <div style={{ position: 'absolute', left: 50, right: 50, top: V.captions.top, height: V.captions.height, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Captions words={scene.words} brand={p.brand} fontSize={62} maxChars={26} />
      </div>
      <ProgressBar brand={p.brand} progress={(offset + frame) / total} height={8} top />
    </AbsoluteFill>
  );
};

const VBody: React.FC<VerticalProps> = (p) => {
  const frame = useCurrentFrame();
  const total = bodyFrames(p);
  const head = useEnter(0);
  const end = p.endCard ? interpolate(frame, [total - 3 * FPS, total - 2.5 * FPS], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }) : 0;
  let offset = 0;
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <div style={{ position: 'absolute', top: 62, left: 0, right: 0, display: 'flex', justifyContent: 'center' }}>
        <Pill color={p.brand.accent} size={26}>
          {p.channelName}
        </Pill>
      </div>
      {p.headline ? (
        <div style={{ position: 'absolute', top: 128, left: 50, right: 50, height: 160, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ fontSize: 58, fontWeight: 850, color: p.brand.text, textAlign: 'center', lineHeight: 1.08, letterSpacing: -1.5, opacity: head }}>{p.headline}</div>
        </div>
      ) : null}
      <Series>
        {p.scenes.map((scene, i) => {
          const start = offset;
          offset += scene.durationInFrames;
          return (
            <Series.Sequence key={i} durationInFrames={scene.durationInFrames}>
              <Html5Audio src={staticFile(scene.audio)} />
              <VScene scene={scene} p={p} offset={start} total={total} />
            </Series.Sequence>
          );
        })}
      </Series>
      {p.endCard ? (
        <div style={{ position: 'absolute', top: V.screen.y + V.screen.h - 120, left: 0, right: 0, display: 'flex', justifyContent: 'center', opacity: end }}>
          <Pill color={p.brand.accent} size={32} filled>
            {p.endCard}
          </Pill>
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

export const WalkVertical: React.FC<VerticalProps> = (p) => withSegments(p, <VBody {...p} />);
