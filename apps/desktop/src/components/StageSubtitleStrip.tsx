import React from 'react';
import { resolveCharacterShortName } from '../lib/characterDisplay';

interface StageSubtitleStripProps {
  characterDisplayName: string;
  emotionLabel: string;
  dialogueVi: string;
  isSpeakingAudio?: boolean;
}

const WAVE_HEIGHTS = [5, 11, 16, 10, 14, 7];

export const StageSubtitleStrip: React.FC<StageSubtitleStripProps> = ({
  characterDisplayName,
  emotionLabel,
  dialogueVi,
  isSpeakingAudio = false,
}) => {
  const shortName = resolveCharacterShortName(characterDisplayName);

  return (
    <div className="stage-subtitle-strip" aria-label="Phụ đề sân khấu">
      <div className="stage-subtitle-meta">
        <span className="stage-subtitle-speaker">{shortName}</span>
        <span className="stage-subtitle-emotion">{emotionLabel}</span>
        <div
          className={`waveform stage-subtitle-wave ${isSpeakingAudio ? 'waveform--speaking' : ''}`}
          data-testid="speaking-waveform"
          aria-hidden="true"
        >
          {WAVE_HEIGHTS.map((height, idx) => (
            <span key={idx} className="wave-bar" style={{ height: `${height}px` }} />
          ))}
        </div>
      </div>
      <p className="stage-subtitle-text">{dialogueVi}</p>
    </div>
  );
};
