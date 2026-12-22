import React from 'react';
import type { ScenePresetId } from '../lib/types';

interface BlueHourSceneBackdropProps {
  sceneId: ScenePresetId;
}

function buildPineTreesPath(
  count: number,
  minH: number,
  maxH: number,
  base: number,
  seed: number,
): string {
  let s = seed;
  const rand = () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };

  const segments: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const x = i * (1440 / count) + rand() * 30 - 15;
    const h = minH + rand() * (maxH - minH);
    const w = h * (0.2 + rand() * 0.06);
    const pts: Array<[number, number]> = [[x, base - h]];
    const tiers = 6;
    for (let t = 1; t <= tiers; t += 1) {
      const y = base - h + ((h * t) / tiers) * 0.92;
      const ww = (w * t) / tiers;
      pts.push([x + ww, y], [x + ww * 0.55, y - h * 0.03]);
    }
    pts.push([x + w * 0.08, base], [x - w * 0.08, base]);
    for (let t = tiers; t >= 1; t -= 1) {
      const y = base - h + ((h * t) / tiers) * 0.92;
      const ww = (w * t) / tiers;
      pts.push([x - ww * 0.55, y - h * 0.03], [x - ww, y]);
    }
    segments.push(
      `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}` +
        pts
          .slice(1)
          .map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`)
          .join('') +
        'Z',
    );
  }
  const baseHeight = 520 - base;
  if (baseHeight > 0) {
    segments.push(`M0,${base}H1440V520H0Z`);
  }
  return segments.join(' ');
}

const FAR_TREES_COUNT = 46;
const NEAR_TREES_COUNT = 22;
const FAR_TREES_PATH = buildPineTreesPath(FAR_TREES_COUNT, 120, 260, 470, 7);
const NEAR_TREES_PATH = buildPineTreesPath(NEAR_TREES_COUNT, 200, 420, 520, 3);

const STARS_PATH = [
  [112, 78, 1.0],
  [194, 136, 1.2],
  [268, 62, 0.8],
  [342, 114, 1.1],
  [418, 172, 0.9],
  [492, 86, 1.3],
  [564, 148, 0.8],
  [638, 68, 1.0],
  [716, 124, 1.2],
  [794, 92, 0.9],
  [862, 164, 1.1],
  [944, 76, 0.8],
  [1142, 108, 1.2],
  [1218, 158, 0.9],
  [1294, 84, 1.1],
  [1368, 132, 1.0],
  [148, 232, 0.8],
  [304, 256, 1.0],
  [472, 238, 0.9],
  [886, 248, 0.8],
  [1168, 244, 1.0],
  [1334, 218, 0.9],
]
  .map(([cx, cy, r]) => `M${cx - r},${cy}a${r},${r} 0 1,0 ${r * 2},0a${r},${r} 0 1,0 ${-r * 2},0`)
  .join(' ');

export const BlueHourSceneBackdrop: React.FC<BlueHourSceneBackdropProps> = React.memo(
  ({ sceneId }) => {
    return (
      <div className={`bh-scene-art bh-scene-art--${sceneId}`}>
        {sceneId === 'default' && (
          <>
            <div className="bh-scene-moon" />
            <svg
              className="bh-scene-stars"
              viewBox="0 0 1440 420"
              preserveAspectRatio="xMidYMin slice"
              aria-hidden="true"
            >
              <path d={STARS_PATH} fill="#e6edf7" opacity="0.46" />
            </svg>
          </>
        )}

        {sceneId === 'sunset_warm' && <div className="bh-scene-dusk-glow" />}

        <svg
          className="bh-scene-trees"
          viewBox="0 0 1440 520"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <g className="bh-trees-far">
            <path d={FAR_TREES_PATH} data-tree-count={FAR_TREES_COUNT} />
          </g>
          <g className="bh-trees-near">
            <path d={NEAR_TREES_PATH} data-tree-count={NEAR_TREES_COUNT} />
          </g>
        </svg>

        <div className="bh-scene-fog-layer" />
      </div>
    );
  },
);

BlueHourSceneBackdrop.displayName = 'BlueHourSceneBackdrop';
