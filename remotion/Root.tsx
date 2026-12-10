import React from 'react';
import { Composition, Still } from 'remotion';
import { Thumbnail } from './Thumbnail';
import { TipShort } from './TipShort';
import { Tutorial } from './Tutorial';
import { Walkthrough } from './Walkthrough';
import { WalkShort } from './WalkShort';
import { WalkVertical } from './WalkVertical';
import { totalFrames } from './segments';
import { FPS, type ThumbnailProps, type TipShortProps, type TutorialProps, type VerticalProps, type WalkthroughProps, type WalkShortProps } from './types';

const brand = {
  background: '#060912',
  surface: '#0E1424',
  primary: '#7C5CFF',
  accent: '#22D3EE',
  text: '#F4F6FB',
  muted: '#8A93A8',
};

// Defaults only matter for Remotion Studio; real renders pass inputProps.
const walkDefaults: WalkthroughProps = { channelName: 'The AI Signal', brand, topic: 'Preview', scenes: [] };
const walkShortDefaults: WalkShortProps = { channelName: 'The AI Signal', brand, hook: 'Preview', audio: 't1.wav', durationInFrames: 300, words: [], levels: [], clip: { video: 'rec.mp4', from: 0, to: 5, events: [] } };
const tutorialDefaults: TutorialProps = { channelName: 'The AI Signal', brand, topic: 'Preview', scenes: [] };
const shortDefaults: TipShortProps = {
  channelName: 'The AI Signal',
  brand,
  hook: 'Preview',
  audio: 't1.wav',
  durationInFrames: 300,
  words: [],
  levels: [],
  visual: { kind: 'card', text: 'Preview' },
};
const thumbDefaults: ThumbnailProps = { channelName: 'The AI Signal', brand, text: 'New AI tool', topic: 'Preview' };

export const Root: React.FC = () => (
  <>
    <Composition
      id="Tutorial"
      component={Tutorial}
      width={1920}
      height={1080}
      fps={FPS}
      durationInFrames={300}
      defaultProps={tutorialDefaults}
      calculateMetadata={({ props }) => ({ durationInFrames: Math.max(30, props.scenes.reduce((a, s) => a + s.durationInFrames, 0)) })}
    />
    <Composition
      id="Walkthrough"
      component={Walkthrough}
      width={1920}
      height={1080}
      fps={FPS}
      durationInFrames={300}
      defaultProps={walkDefaults}
      calculateMetadata={({ props }) => ({ durationInFrames: Math.max(30, totalFrames(props)) })}
    />
    <Composition
      id="WalkVertical"
      component={WalkVertical}
      width={1080}
      height={1920}
      fps={FPS}
      durationInFrames={300}
      defaultProps={walkDefaults as VerticalProps}
      calculateMetadata={({ props }) => ({ durationInFrames: Math.max(30, totalFrames(props)) })}
    />
    <Composition
      id="WalkShort"
      component={WalkShort}
      width={1080}
      height={1920}
      fps={FPS}
      durationInFrames={300}
      defaultProps={walkShortDefaults}
      calculateMetadata={({ props }) => ({ durationInFrames: props.durationInFrames })}
    />
    <Composition
      id="TipShort"
      component={TipShort}
      width={1080}
      height={1920}
      fps={FPS}
      durationInFrames={300}
      defaultProps={shortDefaults}
      calculateMetadata={({ props }) => ({ durationInFrames: props.durationInFrames })}
    />
    <Still id="Thumbnail" component={Thumbnail} width={1280} height={720} defaultProps={thumbDefaults} />
  </>
);
