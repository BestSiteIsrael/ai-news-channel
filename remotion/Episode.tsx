import React from 'react';
import { AbsoluteFill, Html5Audio, interpolate, Series, staticFile, useCurrentFrame } from 'remotion';
import { Background, Captions, HostOrb, MONO, Pill, ProgressBar, SANS, useEnter } from './components';
import type { Brand, EpisodeProps, SceneData } from './types';

const TopBar: React.FC<{ brand: Brand; channelName: string; dateLabel: string; right?: React.ReactNode }> = ({ brand, channelName, dateLabel, right }) => (
  <div style={{ position: 'absolute', top: 56, left: 110, right: 110, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
      <div style={{ width: 22, height: 22, borderRadius: 11, background: `radial-gradient(circle at 35% 35%, #fff, ${brand.accent} 35%, ${brand.primary})`, boxShadow: `0 0 18px ${brand.primary}` }} />
      <div style={{ fontFamily: MONO, fontSize: 24, fontWeight: 700, letterSpacing: 5, color: brand.text, textTransform: 'uppercase' }}>{channelName}</div>
      <div style={{ fontFamily: MONO, fontSize: 22, letterSpacing: 3, color: brand.muted, textTransform: 'uppercase' }}>· {dateLabel}</div>
    </div>
    {right}
  </div>
);

const CaptionBar: React.FC<{ brand: Brand; scene: SceneData }> = ({ brand, scene }) => (
  <div
    style={{
      position: 'absolute',
      left: 110,
      right: 110,
      bottom: 64,
      minHeight: 150,
      padding: '26px 36px',
      borderRadius: 22,
      background: `${brand.surface}d9`,
      border: `1px solid ${brand.text}14`,
      display: 'flex',
      alignItems: 'center',
    }}
  >
    <Captions captions={scene.captions} brand={brand} fontSize={40} maxWidth={1640} />
  </div>
);

const IntroScene: React.FC<{ p: EpisodeProps; scene: SceneData }> = ({ p, scene }) => {
  const frame = useCurrentFrame();
  const title = useEnter(4);
  const teasers = scene.teasers ?? [];
  return (
    <AbsoluteFill>
      <TopBar brand={p.brand} channelName={p.channelName} dateLabel={p.dateLabel} right={<Pill color={p.brand.accent} size={20}>Daily briefing</Pill>} />
      <div style={{ position: 'absolute', left: 60, top: 170, width: 760, height: 640, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <HostOrb brand={p.brand} size={360} levels={scene.levels} label={`${p.hostName.toUpperCase()} · AI HOST`} />
      </div>
      <div style={{ position: 'absolute', left: 860, top: 200, right: 110 }}>
        <div style={{ fontFamily: MONO, fontSize: 24, letterSpacing: 6, color: p.brand.accent, opacity: title }}>TODAY ON</div>
        <div style={{ fontFamily: SANS, fontSize: 96, fontWeight: 850, lineHeight: 1, color: p.brand.text, letterSpacing: -2, marginTop: 14, opacity: title, transform: `translateY(${(1 - title) * 30}px)` }}>
          {p.channelName}
        </div>
        <div style={{ marginTop: 44, display: 'flex', flexDirection: 'column', gap: 22 }}>
          {teasers.map((t, i) => {
            const e = interpolate(frame, [18 + i * 14, 32 + i * 14], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            return (
              <div key={i} style={{ display: 'flex', gap: 22, alignItems: 'baseline', opacity: e, transform: `translateX(${(1 - e) * 40}px)` }}>
                <div style={{ fontFamily: MONO, fontSize: 26, color: p.brand.primary, fontWeight: 700 }}>{String(i + 1).padStart(2, '0')}</div>
                <div style={{ fontFamily: SANS, fontSize: 40, fontWeight: 650, color: p.brand.text }}>{t}</div>
              </div>
            );
          })}
        </div>
      </div>
      <CaptionBar brand={p.brand} scene={scene} />
    </AbsoluteFill>
  );
};

const StoryScene: React.FC<{ p: EpisodeProps; scene: SceneData }> = ({ p, scene }) => {
  const frame = useCurrentFrame();
  const head = useEnter(2);
  const pts = scene.keyPoints ?? [];
  const D = scene.durationInFrames;
  const whyAt = Math.floor(D * 0.7);
  const why = interpolate(frame, [whyAt, whyAt + 14], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill>
      <TopBar
        brand={p.brand}
        channelName={p.channelName}
        dateLabel={p.dateLabel}
        right={<Pill color={p.brand.primary} size={20} filled>{`Story ${scene.index} / ${scene.total}`}</Pill>}
      />
      <div style={{ position: 'absolute', left: 110, top: 160, width: 1130 }}>
        <div style={{ opacity: head }}>
          <Pill color={p.brand.accent} size={20}>{scene.sourceLabel}</Pill>
        </div>
        <div
          style={{
            fontFamily: SANS,
            fontSize: 76,
            fontWeight: 850,
            lineHeight: 1.04,
            letterSpacing: -1.5,
            color: p.brand.text,
            marginTop: 28,
            opacity: head,
            transform: `translateY(${(1 - head) * 36}px)`,
          }}
        >
          {scene.heading}
        </div>
        <div style={{ marginTop: 40, display: 'flex', flexDirection: 'column', gap: 20 }}>
          {pts.map((k, i) => {
            const at = Math.floor((D * 0.62 * (i + 0.6)) / pts.length);
            const e = interpolate(frame, [at, at + 12], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 22, opacity: e, transform: `translateX(${(1 - e) * -30}px)` }}>
                <div
                  style={{
                    fontFamily: MONO,
                    fontSize: 22,
                    fontWeight: 700,
                    color: p.brand.background,
                    background: p.brand.accent,
                    borderRadius: 10,
                    padding: '6px 12px',
                  }}
                >
                  {String(i + 1).padStart(2, '0')}
                </div>
                <div style={{ fontFamily: SANS, fontSize: 38, fontWeight: 600, color: p.brand.text }}>{k}</div>
              </div>
            );
          })}
        </div>
        {scene.whyItMatters ? (
          <div
            style={{
              marginTop: 36,
              padding: '20px 26px',
              borderLeft: `5px solid ${p.brand.primary}`,
              background: `${p.brand.primary}17`,
              borderRadius: 8,
              opacity: why,
              transform: `translateY(${(1 - why) * 16}px)`,
            }}
          >
            <div style={{ fontFamily: MONO, fontSize: 18, letterSpacing: 4, color: p.brand.primary, fontWeight: 700 }}>WHY IT MATTERS</div>
            <div style={{ fontFamily: SANS, fontSize: 30, fontWeight: 500, color: p.brand.text, marginTop: 8, lineHeight: 1.3 }}>{scene.whyItMatters}</div>
          </div>
        ) : null}
      </div>
      <div style={{ position: 'absolute', right: 70, top: 200, width: 560, height: 560, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <HostOrb brand={p.brand} size={280} levels={scene.levels} />
      </div>
      <CaptionBar brand={p.brand} scene={scene} />
      <ProgressBar brand={p.brand} durationInFrames={D} height={6} />
    </AbsoluteFill>
  );
};

const OutroScene: React.FC<{ p: EpisodeProps; scene: SceneData }> = ({ p, scene }) => {
  const e = useEnter(4);
  return (
    <AbsoluteFill>
      <TopBar brand={p.brand} channelName={p.channelName} dateLabel={p.dateLabel} />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', flexDirection: 'column', paddingBottom: 200 }}>
        <HostOrb brand={p.brand} size={260} levels={scene.levels} />
        <div style={{ fontFamily: SANS, fontSize: 76, fontWeight: 850, color: p.brand.text, letterSpacing: -1.5, marginTop: 10, opacity: e, transform: `translateY(${(1 - e) * 24}px)` }}>
          See you tomorrow.
        </div>
        <div style={{ display: 'flex', gap: 18, marginTop: 26, opacity: e }}>
          <Pill color={p.brand.accent} size={22} filled>Subscribe</Pill>
          <Pill color={p.brand.text} size={22}>Sources in the description</Pill>
        </div>
      </AbsoluteFill>
      <CaptionBar brand={p.brand} scene={scene} />
    </AbsoluteFill>
  );
};

/** Short cross-fade at the start of each scene. */
const FadeIn: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const frame = useCurrentFrame();
  const o = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });
  return <AbsoluteFill style={{ opacity: o }}>{children}</AbsoluteFill>;
};

export const Episode: React.FC<EpisodeProps> = (p) => (
  <AbsoluteFill style={{ fontFamily: SANS }}>
    <Background brand={p.brand} />
    <Series>
      {p.scenes.map((scene, i) => (
        <Series.Sequence key={i} durationInFrames={scene.durationInFrames}>
          <Html5Audio src={staticFile(scene.audio)} />
          <FadeIn>
            {scene.kind === 'intro' ? <IntroScene p={p} scene={scene} /> : scene.kind === 'outro' ? <OutroScene p={p} scene={scene} /> : <StoryScene p={p} scene={scene} />}
          </FadeIn>
        </Series.Sequence>
      ))}
    </Series>
  </AbsoluteFill>
);
