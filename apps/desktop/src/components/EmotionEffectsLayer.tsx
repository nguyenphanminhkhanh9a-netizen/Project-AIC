import React from 'react';

interface EmotionEffectsLayerProps {
  effects: string[];
}

export const EmotionEffectsLayer: React.FC<EmotionEffectsLayerProps> = ({ effects }) => {
  if (!effects || effects.length === 0) {
    return null;
  }

  const activeSet = new Set(effects);

  return (
    <div className="emotion-effects-layer" aria-hidden="true" data-effects={effects.join(',')}>
      {activeSet.has('blush_glow') && <div className="effect-blush-glow" />}
      {activeSet.has('warm_glow') && <div className="effect-warm-glow" />}
      {activeSet.has('gentle_aura') && <div className="effect-gentle-aura" />}
      {activeSet.has('pout_pulse') && <div className="effect-pout-pulse" />}

      {activeSet.has('soft_sparkle') && (
        <div className="effect-sparkles">
          <span className="sparkle-dot sparkle-1">✦</span>
          <span className="sparkle-dot sparkle-2">✧</span>
          <span className="sparkle-dot sparkle-3">✦</span>
        </div>
      )}

      {activeSet.has('sakura_petals') && (
        <div className="effect-sakura-petals">
          <span className="sakura-petal petal-1" />
          <span className="sakura-petal petal-2" />
          <span className="sakura-petal petal-3" />
          <span className="sakura-petal petal-4" />
        </div>
      )}
    </div>
  );
};
