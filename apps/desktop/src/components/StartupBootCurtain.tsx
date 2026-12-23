import React, { useEffect, useRef, useState } from 'react';
import { resolveCharacterFullKanji } from '../lib/characterDisplay';

export interface StartupBootCurtainProps {
  ready: boolean;
  step: 1 | 2 | 3;
  hasError: boolean;
  timedOut: boolean;
  characterName: string;
  version?: string;
  onRetry: () => void;
  onSkip: () => void;
  onRevealed?: () => void;
}

type BootPhase = 'loading' | 'revealing' | 'done';

function formatShortVersion(version?: string): string {
  const raw = (version ?? '0.5.0').trim().replace(/^v/i, '');
  const parts = raw.split('.');
  if (parts.length >= 2) {
    return `v${parts[0]}.${parts[1]}`;
  }
  return `v${raw || '0.5'}`;
}

export const StartupBootCurtain: React.FC<StartupBootCurtainProps> = ({
  ready,
  step,
  hasError,
  timedOut,
  characterName,
  version = '0.5.0',
  onRetry,
  onSkip,
  onRevealed,
}) => {
  const [phase, setPhase] = useState<BootPhase>('loading');
  const revealedCbRef = useRef(onRevealed);
  revealedCbRef.current = onRevealed;

  useEffect(() => {
    if (!ready || phase !== 'loading') {
      return;
    }
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      setPhase('done');
      revealedCbRef.current?.();
      return;
    }
    setPhase('revealing');
  }, [phase, ready]);

  useEffect(() => {
    if (phase !== 'revealing') {
      return;
    }
    const timer = window.setTimeout(() => {
      setPhase('done');
      revealedCbRef.current?.();
    }, 520);
    return () => {
      window.clearTimeout(timer);
    };
  }, [phase]);

  if (phase === 'done') {
    return null;
  }

  const kanji = resolveCharacterFullKanji(characterName);
  const shortVersion = formatShortVersion(version);
  const stepLabel = `0${step} / 03`;
  const progressPct = step === 1 ? '33%' : step === 2 ? '66%' : '100%';

  let statusMessage = 'Đang đánh thức hệ thống…';
  if (hasError) {
    statusMessage = 'Không thể khởi động hệ thống nền.';
  } else if (timedOut) {
    statusMessage = 'Khởi động lâu hơn dự kiến.';
  } else if (step === 2) {
    statusMessage = 'Đang đồng bộ ký ức & bối cảnh…';
  } else if (step === 3) {
    statusMessage = ready ? 'Sẵn sàng.' : 'Đang chuẩn bị hình ảnh nhân vật…';
  }

  return (
    <div
      className={`bh-boot-curtain ${phase === 'revealing' ? 'is-revealing' : ''}`.trim()}
      data-testid="startup-boot-curtain"
      aria-busy={phase === 'loading'}
    >
      <div className="bh-boot-wing bh-boot-wing--left">
        <div className="bh-boot-left-brand" aria-hidden="true">
          <span className="bh-boot-title">project aic</span>
          <span className="bh-boot-character">{characterName.toUpperCase()}</span>
        </div>
      </div>

      <div className="bh-boot-wing bh-boot-wing--right">
        <p className="bh-boot-kanji" aria-hidden="true">
          {kanji}
        </p>
      </div>

      <span className="bh-boot-seam" aria-hidden="true" />
      <span className="bh-boot-corner bh-boot-corner--tl" aria-hidden="true" />
      <span className="bh-boot-corner bh-boot-corner--tr" aria-hidden="true" />
      <span className="bh-boot-corner bh-boot-corner--bl" aria-hidden="true" />
      <span className="bh-boot-corner bh-boot-corner--br" aria-hidden="true" />

      <div className="bh-boot-chrome">
        <div className="bh-boot-top">
          <span className="bh-boot-kicker">BLUE HOUR</span>
          <span className="bh-boot-version">{shortVersion}</span>
        </div>

        <div className="bh-boot-bottom">
          <div className="bh-boot-status-block">
            <span className="bh-boot-status-text">{statusMessage}</span>
            {(hasError || timedOut) && phase === 'loading' && (
              <div className="bh-boot-actions">
                <button
                  type="button"
                  className="bh-boot-retry-btn"
                  onClick={onRetry}
                >
                  Thử kết nối lại
                </button>
                <button
                  type="button"
                  className="bh-boot-skip-btn"
                  onClick={onSkip}
                >
                  Bỏ qua
                </button>
              </div>
            )}
          </div>
          <span className="bh-boot-counter">{stepLabel}</span>
        </div>
      </div>

      <div className="bh-boot-progress-track" aria-hidden="true">
        <span className="bh-boot-progress-fill" style={{ width: progressPct }} />
      </div>
    </div>
  );
};
