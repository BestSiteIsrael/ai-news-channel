import React from 'react';
import { AbsoluteFill, OffthreadVideo, Series, staticFile } from 'remotion';
import type { Segment, WalkthroughProps } from './types';

/**
 * Optional presenter clips around a walkthrough.
 *
 * The walkthrough is rendered as one block inside a Series: an opening clip only delays the whole
 * block, so narration, clicks, zooms and captions keep exactly the same timing relative to each
 * other (and relative to the start of the walkthrough). Without segments the output is identical
 * to rendering the walkthrough alone.
 */
export const bodyFrames = (p: Pick<WalkthroughProps, 'scenes'>) => p.scenes.reduce((a, s) => a + s.durationInFrames, 0);

export const totalFrames = (p: Pick<WalkthroughProps, 'scenes' | 'opening' | 'closing'>) =>
  (p.opening?.durationInFrames ?? 0) + bodyFrames(p) + (p.closing?.durationInFrames ?? 0);

const Clip: React.FC<{ seg: Segment }> = ({ seg }) => (
  <AbsoluteFill style={{ background: '#000' }}>
    {/* The clip keeps its own audio (the presenter's voice). */}
    <OffthreadVideo src={staticFile(seg.video)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
  </AbsoluteFill>
);

export function withSegments(p: Pick<WalkthroughProps, 'scenes' | 'opening' | 'closing'>, body: React.ReactElement): React.ReactElement {
  if (!p.opening && !p.closing) return body;
  return (
    <Series>
      {p.opening ? (
        <Series.Sequence durationInFrames={p.opening.durationInFrames}>
          <Clip seg={p.opening} />
        </Series.Sequence>
      ) : null}
      <Series.Sequence durationInFrames={Math.max(1, bodyFrames(p))}>{body}</Series.Sequence>
      {p.closing ? (
        <Series.Sequence durationInFrames={p.closing.durationInFrames}>
          <Clip seg={p.closing} />
        </Series.Sequence>
      ) : null}
    </Series>
  );
}
