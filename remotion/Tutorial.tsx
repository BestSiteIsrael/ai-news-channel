import React from 'react';
import { AbsoluteFill, Html5Audio, interpolate, Series, staticFile, useCurrentFrame } from 'remotion';
import { Background, BrowserShot, BulletsCard, Captions, CodeWindow, Host, MONO, Pill, ProgressBar, SANS, TextCard, useEnter } from './components';
import type { Brand, TutorialProps, TutorialScene } from './types';

const W = 1920;
const VIS_TOP = 138;
const VIS_H = 772;
const SIDE = 110;

const Visual: React.FC<{ scene: TutorialScene; brand: Brand; width: number; height: number; maxZoom?: number }> = ({ scene, brand, width, height, maxZoom }) => {
  const v = scene.visual;
  if (v.kind === 'page') return <BrowserShot shot={v.shot} brand={brand} width={width} height={height} duration={scene.durationInFrames} maxZoom={maxZoom} />;
  if (v.kind === 'code') return <CodeWindow code={v.code} language={v.language} title={v.title} brand={brand} width={width} height={height} duration={scene.durationInFrames} />;
  return <TextCard text={v.text || scene.title} brand={brand} width={width} height={height} fontSize={84} />;
};

const SceneView: React.FC<{ scene: TutorialScene; p: TutorialProps; offset: number; total: number }> = ({ scene, p, offset, total }) => {
  const frame = useCurrentFrame();
  const head = useEnter(2);
  const fade = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });
  const hasBullets = !!scene.bullets?.length && ['usecase', 'limits', 'verdict'].includes(scene.role);
  const isOutro = scene.role === 'outro';
  const visW = hasBullets ? 1120 : W - SIDE * 2;
  return (
    <AbsoluteFill style={{ opacity: fade }}>
      {/* header */}
      <div style={{ position: 'absolute', top: 34, left: SIDE, right: SIDE, height: 84, display: 'flex', alignItems: 'center', gap: 22 }}>
        {scene.label ? (
          <div style={{ opacity: head }}>
            <Pill color={p.brand.accent} size={22} filled>
              {scene.label}
            </Pill>
          </div>
        ) : null}
        <div
          style={{
            fontFamily: SANS,
            fontSize: 50,
            fontWeight: 850,
            letterSpacing: -1,
            color: p.brand.text,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            flex: 1,
            opacity: head,
            transform: `translateY(${(1 - head) * 18}px)`,
          }}
        >
          {scene.title}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ fontFamily: MONO, fontSize: 18, letterSpacing: 4, color: p.brand.muted, textTransform: 'uppercase' }}>{p.channelName}</div>
          <Host brand={p.brand} size={46} levels={scene.levels} />
        </div>
      </div>

      {/* visual */}
      {isOutro ? (
        <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', flexDirection: 'column', paddingBottom: 140 }}>
          <Host brand={p.brand} size={220} levels={scene.levels} />
          <div style={{ fontFamily: SANS, fontSize: 74, fontWeight: 850, color: p.brand.text, letterSpacing: -1.5, marginTop: 8 }}>A new AI tool. Every day.</div>
          <div style={{ display: 'flex', gap: 18, marginTop: 26 }}>
            <Pill color={p.brand.accent} size={24} filled>
              Subscribe
            </Pill>
            <Pill color={p.brand.text} size={24}>
              Links in the description
            </Pill>
          </div>
        </AbsoluteFill>
      ) : (
        <div style={{ position: 'absolute', top: VIS_TOP, left: SIDE, display: 'flex', gap: 40, alignItems: 'center' }}>
          <Visual scene={scene} brand={p.brand} width={visW} height={VIS_H} maxZoom={hasBullets ? 1.8 : 2.1} />
          {hasBullets ? (
            <BulletsCard
              bullets={scene.bullets!}
              brand={p.brand}
              duration={scene.durationInFrames}
              width={W - SIDE * 2 - visW - 40}
              fontSize={34}
              title={scene.role === 'limits' ? 'The catch' : scene.role === 'verdict' ? 'Verdict' : 'Use it for'}
            />
          ) : null}
        </div>
      )}

      {/* captions */}
      <div style={{ position: 'absolute', left: SIDE, right: SIDE, top: VIS_TOP + VIS_H + 18, height: 120, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Captions words={scene.words} brand={p.brand} fontSize={42} maxChars={64} />
      </div>
      <ProgressBar brand={p.brand} progress={(offset + frame) / total} height={6} />
    </AbsoluteFill>
  );
};

export const Tutorial: React.FC<TutorialProps> = (p) => {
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
