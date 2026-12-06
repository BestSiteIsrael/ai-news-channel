import React from 'react';
import { Composition, Still } from 'remotion';
import { Episode } from './Episode';
import { Short } from './Short';
import { Thumbnail } from './Thumbnail';
import { FPS, type EpisodeProps, type ShortProps, type ThumbnailProps } from './types';

const brand = {
  background: '#060912',
  surface: '#0E1424',
  primary: '#7C5CFF',
  accent: '#22D3EE',
  text: '#F4F6FB',
  muted: '#8A93A8',
};

// Default props only matter for Remotion Studio previews; real renders pass inputProps.
const episodeDefaults: EpisodeProps = {
  channelName: 'The AI Signal',
  hostName: 'Signal',
  tagline: 'The AI news that matters, in minutes.',
  dateLabel: 'Dec 6',
  brand,
  scenes: [],
};

const shortDefaults: ShortProps = {
  channelName: 'The AI Signal',
  hostName: 'Signal',
  brand,
  hook: 'Preview',
  keyPoints: [],
  sourceLabel: '',
  audio: 'short-0.wav',
  durationInFrames: 300,
  captions: [],
  levels: [],
};

const thumbDefaults: ThumbnailProps = { channelName: 'The AI Signal', brand, text: 'AI news today', dateLabel: 'Dec 6' };

export const Root: React.FC = () => (
  <>
    <Composition
      id="Episode"
      component={Episode}
      width={1920}
      height={1080}
      fps={FPS}
      durationInFrames={300}
      defaultProps={episodeDefaults}
      calculateMetadata={({ props }) => ({
        durationInFrames: Math.max(30, props.scenes.reduce((a, s) => a + s.durationInFrames, 0)),
      })}
    />
    <Composition
      id="Short"
      component={Short}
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
