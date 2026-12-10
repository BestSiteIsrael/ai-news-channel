import React, { useMemo } from 'react';
import { AbsoluteFill, Freeze, Html5Audio, Img, interpolate, OffthreadVideo, Sequence, Series, staticFile, useCurrentFrame } from 'remotion';
import { withSegments } from './segments';
import { Background, Captions, Pill, ProgressBar, SANS, useEnter } from './components';
import type { Brand, RecClip, WalkScene, WalkthroughProps } from './types';
import { FPS } from './types';
import { cameraAt, cursorAt, planClip, SRC_H, SRC_W } from './walk';

// The "screen" sits on the channel background like a Screen Studio recording.
const SCREEN_S = 0.86;
const SCREEN_W = SRC_W * SCREEN_S; // 1651
const SCREEN_H = SRC_H * SCREEN_S; // 929
const SCREEN_X = (1920 - SCREEN_W) / 2;
const SCREEN_Y = 24;

const Cursor: React.FC<{ size: number }> = ({ size }) => (
  <svg width={size} height={size * 1.4} viewBox="0 0 20 28" style={{ filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.45))', overflow: 'visible' }}>
    <path d="M1.5 1.5 L1.5 22.5 L7 17.3 L10.6 26 L14 24.6 L10.4 16 L18 16 Z" fill="#111" stroke="#fff" strokeWidth={1.6} strokeLinejoin="round" />
  </svg>
);

/** Plays the recording through the time map, with auto-zoom, a cursor and click ripples. */
export const RecView: React.FC<{ clip: RecClip; duration: number; brand: Brand; outW?: number; view?: { w: number; h: number }; zoomBoost?: number; restZoom?: number }> = ({
  clip,
  duration,
  brand,
  outW = SCREEN_W,
  view = { w: SRC_W, h: SRC_H },
  zoomBoost = 1,
  restZoom = 1.3,
}) => {
  const frame = useCurrentFrame();
  const t = frame / FPS;
  const { pieces, events } = useMemo(() => planClip(clip, duration), [clip, duration]);

  const cam = cameraAt(events, t, view, zoomBoost, restZoom);
  const cur = cursorAt(events, t);
  const S = (outW / view.w) * cam.scale;
  const tx = -(cam.cx - view.w / 2 / cam.scale);
  const ty = -(cam.cy - view.h / 2 / cam.scale);
  const cursorSize = 26 / S * (1 + 0.25 * (cam.scale - 1));
  const ripple = cur.clickAge >= 0 && cur.clickAge < 0.6 ? cur.clickAge / 0.6 : -1;
  const src = staticFile(clip.video);

  return (
    <AbsoluteFill style={{ overflow: 'hidden', background: '#fff' }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: SRC_W, height: SRC_H, transformOrigin: '0 0', transform: `scale(${S}) translate(${tx}px, ${ty}px)` }}>
        {pieces.map((p, i) => {
          const from = Math.round(p.outStart * FPS);
          const dur = Math.max(1, Math.round(p.outEnd * FPS) - from);
          return (
            <Sequence key={i} from={from} durationInFrames={dur} layout="none">
              <div style={{ position: 'absolute', inset: 0 }}>
                {p.rate === 0 ? (
                  // Seek with the video's own startFrom and freeze at 0: a Freeze frame is a
                  // composition frame and is clamped to the composition's length, so a short
                  // (shorter than the recording) showed footage from the wrong part of the take.
                  <Freeze frame={0}>
                    <OffthreadVideo src={src} muted startFrom={Math.max(0, Math.round(p.srcStart * FPS))} style={{ width: SRC_W, height: SRC_H }} />
                  </Freeze>
                ) : (
                  <OffthreadVideo src={src} muted startFrom={Math.round(p.srcStart * FPS)} playbackRate={p.rate} style={{ width: SRC_W, height: SRC_H }} />
                )}
              </div>
            </Sequence>
          );
        })}
        {/* soft highlight around the element being used */}
        {events.map((e, i) => {
          const a = interpolate(t, [e.t - 0.7, e.t - 0.2, e.t + 0.9, e.t + 1.4], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
          if (a <= 0 || e.kind === 'scroll' || e.kind === 'look') return null;
          const pad = 8;
          return (
            <div
              key={`h${i}`}
              style={{
                position: 'absolute',
                left: e.box.x - pad,
                top: e.box.y - pad,
                width: e.box.w + pad * 2,
                height: e.box.h + pad * 2,
                borderRadius: 12,
                border: `${3 / S}px solid ${brand.accent}`,
                boxShadow: `0 0 ${24 / S}px ${brand.accent}88`,
                opacity: a,
              }}
            />
          );
        })}
        {ripple >= 0 ? (
          <div
            style={{
              position: 'absolute',
              left: cur.x - (60 / S) * ripple,
              top: cur.y - (60 / S) * ripple,
              width: (120 / S) * ripple,
              height: (120 / S) * ripple,
              borderRadius: '50%',
              background: `${brand.accent}55`,
              border: `${2 / S}px solid ${brand.accent}`,
              opacity: 1 - ripple,
            }}
          />
        ) : null}
        {events.length ? (
          <div style={{ position: 'absolute', left: cur.x - cursorSize * 0.08, top: cur.y - cursorSize * 0.06 }}>
            <Cursor size={cursorSize} />
          </div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
};

const ImageView: React.FC<{ file: string; duration: number }> = ({ file, duration }) => {
  const frame = useCurrentFrame();
  const z = interpolate(frame, [0, duration * FPS], [1.0, 1.08]);
  return (
    <AbsoluteFill style={{ overflow: 'hidden', background: '#0b0f1a' }}>
      <Img src={staticFile(file)} style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${z})` }} />
    </AbsoluteFill>
  );
};

const CardView: React.FC<{ text: string; sub?: string; brand: Brand }> = ({ text, sub, brand }) => {
  const e = useEnter(0);
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', flexDirection: 'column', background: `linear-gradient(135deg, ${brand.surface}, ${brand.background})`, padding: 120 }}>
      <div style={{ fontFamily: SANS, fontSize: 96, fontWeight: 850, color: brand.text, textAlign: 'center', letterSpacing: -2, lineHeight: 1.05, opacity: e, transform: `translateY(${(1 - e) * 30}px)` }}>{text}</div>
      {sub ? <div style={{ fontFamily: SANS, fontSize: 40, color: brand.muted, marginTop: 28, textAlign: 'center', opacity: e }}>{sub}</div> : null}
    </AbsoluteFill>
  );
};

const SceneView: React.FC<{ scene: WalkScene; p: WalkthroughProps; offset: number; total: number }> = ({ scene, p, offset, total }) => {
  const frame = useCurrentFrame();
  const dur = scene.durationInFrames / FPS;
  const chip = useEnter(4);
  const fade = interpolate(frame, [0, 6], [0, 1], { extrapolateRight: 'clamp' });
  const v = scene.visual;
  return (
    <AbsoluteFill style={{ opacity: fade }}>
      <div
        style={{
          position: 'absolute',
          left: SCREEN_X,
          top: SCREEN_Y,
          width: SCREEN_W,
          height: SCREEN_H,
          borderRadius: 18,
          overflow: 'hidden',
          boxShadow: '0 30px 80px rgba(0,0,0,.55), 0 0 0 1px rgba(255,255,255,.08)',
        }}
      >
        {v.kind === 'rec' ? <RecView clip={v.clip} duration={dur} brand={p.brand} /> : null}
        {v.kind === 'image' ? <ImageView file={v.file} duration={dur} /> : null}
        {v.kind === 'card' ? <CardView text={v.text} sub={v.sub} brand={p.brand} /> : null}
        {v.kind === 'presenter' ? <OffthreadVideo src={staticFile(v.video)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : null}
        {scene.label ? (
          <div style={{ position: 'absolute', left: 26, top: 22, display: 'flex', alignItems: 'center', gap: 14, opacity: chip, transform: `translateY(${(1 - chip) * -16}px)` }}>
            <Pill color={p.brand.accent} size={22} filled>
              {scene.label}
            </Pill>
            <div style={{ fontFamily: SANS, fontSize: 30, fontWeight: 750, color: '#fff', background: 'rgba(8,12,22,.78)', padding: '8px 18px', borderRadius: 12 }}>{scene.title}</div>
          </div>
        ) : null}
      </div>
      <div style={{ position: 'absolute', left: 120, right: 120, top: SCREEN_Y + SCREEN_H + 8, height: 1080 - SCREEN_Y - SCREEN_H - 16, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Captions words={scene.words} brand={p.brand} fontSize={40} maxChars={70} />
      </div>
      <ProgressBar brand={p.brand} progress={(offset + frame) / total} height={5} />
    </AbsoluteFill>
  );
};

/** The tutorial itself: scenes back to back, each with its own narration track. */
const WalkBody: React.FC<WalkthroughProps> = (p) => {
  const total = p.scenes.reduce((a, s) => a + s.durationInFrames, 0);
  let offset = 0;
  return (
    <AbsoluteFill style={{ fontFamily: SANS }}>
      <Background brand={p.brand} />
      <Series>
        {p.scenes.map((scene, i) => {
          const start = offset;
          offset += scene.durationInFrames;
          return (
            <Series.Sequence key={i} durationInFrames={scene.durationInFrames}>
              <Html5Audio src={staticFile(scene.audio)} />
              <SceneView scene={scene} p={p} offset={start} total={total} />
            </Series.Sequence>
          );
        })}
      </Series>
    </AbsoluteFill>
  );
};

/** Landscape tutorial, with optional presenter clips before and after it. */
export const Walkthrough: React.FC<WalkthroughProps> = (p) => withSegments(p, <WalkBody {...p} />);
