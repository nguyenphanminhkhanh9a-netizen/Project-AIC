import React from 'react';

interface CompanionStageProps {
  characterName: string;
  spriteUrl: string | null;
  emotionLabel: string;
}

export const CompanionStage: React.FC<CompanionStageProps> = ({
  characterName,
  spriteUrl,
  emotionLabel,
}) => {
  return (
    <div className="stage-backdrop" aria-label="Sân khấu nhân vật">
      <div className="aura-pink" aria-hidden="true" />
      <div className="aura-lavender" aria-hidden="true" />
      <p className="stage-watermark" aria-hidden="true">
        中野 三玖
      </p>

      <div className="character-stage-slot">
        {spriteUrl ? (
          <img
            src={spriteUrl}
            alt={`${characterName} (${emotionLabel})`}
            className="character-sprite-img"
          />
        ) : (
          <div className="character-fallback-card">
            <p className="character-fallback-kanji">中野 三玖</p>
            <p className="character-fallback-sub">
              {characterName} · Đang chờ nạp sprite từ Character Pack
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
