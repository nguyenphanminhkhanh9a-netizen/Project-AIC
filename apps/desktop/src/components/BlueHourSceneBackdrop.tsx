import React, { useMemo } from 'react';
import type { ScenePresetId } from '../lib/types';

interface BlueHourSceneBackdropProps {
  sceneId: ScenePresetId;
}

interface TreeSilhouette {
  key: string;
  points: string;
}

function generatePineTrees(
  count: number,
  minH: number,
  maxH: number,
  base: number,
  seed: number,
): TreeSilhouette[] {
  let s = seed;
  const rand = () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };

  const trees: TreeSilhouette[] = [];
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
    trees.push({
      key: `${seed}-${i}`,
      points: pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' '),
    });
  }
  return trees;
}

const STARS: Array<{ cx: number; cy: number; r: number; o: number }> = [
  { cx: 112, cy: 78, r: 1.0, o: 0.45 },
  { cx: 194, cy: 136, r: 1.2, o: 0.55 },
  { cx: 268, cy: 62, r: 0.8, o: 0.35 },
  { cx: 342, cy: 114, r: 1.1, o: 0.48 },
  { cx: 418, cy: 172, r: 0.9, o: 0.38 },
  { cx: 492, cy: 86, r: 1.3, o: 0.52 },
  { cx: 564, cy: 148, r: 0.8, o: 0.34 },
  { cx: 638, cy: 68, r: 1.0, o: 0.42 },
  { cx: 716, cy: 124, r: 1.2, o: 0.5 },
  { cx: 794, cy: 92, r: 0.9, o: 0.4 },
  { cx: 862, cy: 164, r: 1.1, o: 0.44 },
  { cx: 944, cy: 76, r: 0.8, o: 0.36 },
  { cx: 1142, cy: 108, r: 1.2, o: 0.52 },
  { cx: 1218, cy: 158, r: 0.9, o: 0.42 },
  { cx: 1294, cy: 84, r: 1.1, o: 0.48 },
  { cx: 1368, cy: 132, r: 1.0, o: 0.44 },
  { cx: 148, cy: 232, r: 0.8, o: 0.3 },
  { cx: 304, cy: 256, r: 1.0, o: 0.36 },
  { cx: 472, cy: 238, r: 0.9, o: 0.32 },
  { cx: 886, cy: 248, r: 0.8, o: 0.3 },
  { cx: 1168, cy: 244, r: 1.0, o: 0.38 },
  { cx: 1334, cy: 218, r: 0.9, o: 0.34 },
];

export const BlueHourSceneBackdrop: React.FC<BlueHourSceneBackdropProps> = ({ sceneId }) => {
  const { farTrees, nearTrees } = useMemo(
    () => ({
      farTrees: generatePineTrees(46, 120, 260, 470, 7),
      nearTrees: generatePineTrees(22, 200, 420, 520, 3),
    }),
    [],
  );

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
            {STARS.map((star, idx) => (
              <circle
                key={idx}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fill="#e6edf7"
                opacity={star.o}
              />
            ))}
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
          {farTrees.map((tree) => (
            <polygon key={tree.key} points={tree.points} />
          ))}
          <rect x="0" y="470" width="1440" height="50" />
        </g>
        <g className="bh-trees-near">
          {nearTrees.map((tree) => (
            <polygon key={tree.key} points={tree.points} />
          ))}
          <rect x="0" y="518" width="1440" height="4" />
        </g>
      </svg>

      <div className="bh-scene-fog-layer" />
    </div>
  );
};
