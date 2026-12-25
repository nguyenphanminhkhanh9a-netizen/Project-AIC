import React, { useEffect, useRef, useState } from 'react';
import {
  BOOT_VARIANT_LABELS,
  startBootCanvasEngine,
  type BootCanvasController,
  type BootVariantId,
} from '../lib/bootCurtainRenderer';
import { resolveCharacterFullKanji } from '../lib/characterDisplay';

export interface StartupBootCurtainProps {
  ready: boolean;
  step: 1 | 2 | 3;
  hasError: boolean;
  timedOut: boolean;
  characterName: string;
  version?: string;
  variant?: BootVariantId;
  onRetry: () => void;
  onSkip: () => void;
  onRevealed?: () => void;
}

type BootPhase = 'loading' | 'revealing' | 'done';

export const REVEAL_DURATION_MS = 760;

function formatShortVersion(version?: string): string {
  const raw = (version ?? '0.5.0').trim().replace(/^v/i, '');
  const parts = raw.split('.');
  if (parts.length >= 2) {
    return `v${parts[0]}.${parts[1]}`;
  }
  return `v${raw || '0.5'}`;
}

function renderMaskedWord(text: string, baseDelayMs = 80, stepMs = 42): React.ReactNode {
  return [...text].map((ch, idx) => (
    <span key={`${idx}-${ch}`} className="bh-boot-mask-line">
      <span
        className="bh-boot-mask-glyph"
        style={{ animationDelay: `${baseDelayMs + idx * stepMs}ms` }}
      >
        {ch === ' ' ? '\u00A0' : ch}
      </span>
    </span>
  ));
}

export const StartupBootCurtain: React.FC<StartupBootCurtainProps> = ({
  ready,
  step,
  hasError,
  timedOut,
  characterName,
  version = '0.5.0',
  variant = 'a1',
  onRetry,
  onSkip,
  onRevealed,
}) => {
  const [phase, setPhase] = useState<BootPhase>('loading');
  const revealedCbRef = useRef(onRevealed);
  revealedCbRef.current = onRevealed;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<BootCanvasController | null>(null);
  const progressFillRef = useRef<HTMLSpanElement | null>(null);
  const progressPctRef = useRef<HTMLSpanElement | null>(null);

  const kanji = resolveCharacterFullKanji(characterName);
  const coreLabel = kanji.replace(/\s+/g, '').slice(-2) || characterName.slice(0, 2);
  const isDone = phase === 'done';
  const targetProgress = ready ? 1.0 : step === 1 ? 0.34 : step === 2 ? 0.7 : 0.94;
  const targetProgressRef = useRef(targetProgress);
  targetProgressRef.current = targetProgress;

  useEffect(() => {
    if (isDone || !canvasRef.current) {
      return;
    }
    if (progressFillRef.current && !progressFillRef.current.style.width) {
      progressFillRef.current.style.width = '4%';
    }
    if (progressPctRef.current && !progressPctRef.current.textContent) {
      progressPctRef.current.textContent = '04%';
    }
    const controller = startBootCanvasEngine(canvasRef.current, variant, {
      coreLabel,
      onProgressPercent: (pct) => {
        if (progressFillRef.current) {
          progressFillRef.current.style.width = `${pct}%`;
        }
        if (progressPctRef.current) {
          progressPctRef.current.textContent = `${String(pct).padStart(2, '0')}%`;
        }
      },
    });
    engineRef.current = controller;
    controller.setTargetProgress(targetProgressRef.current);
    return () => {
      controller.destroy();
      if (engineRef.current === controller) {
        engineRef.current = null;
      }
    };
  }, [coreLabel, isDone, variant]);

  useEffect(() => {
    engineRef.current?.setTargetProgress(targetProgress);
  }, [targetProgress]);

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
    engineRef.current?.triggerReveal?.();
    const timer = window.setTimeout(() => {
      setPhase('done');
      revealedCbRef.current?.();
    }, REVEAL_DURATION_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [phase]);

  if (phase === 'done') {
    return null;
  }

  const shortVersion = formatShortVersion(version);
  const stepLabel = `0${step} / 03`;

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
      className={`bh-boot-curtain bh-boot-curtain--${variant} ${
        phase === 'revealing' ? 'is-revealing' : ''
      }`.trim()}
      data-testid="startup-boot-curtain"
      data-boot-variant={variant}
      aria-busy={phase === 'loading'}
    >
      {variant === 'a1' && (
        <>
          <div className="bh-boot-wing bh-boot-wing--left" aria-hidden="true" />
          <div className="bh-boot-wing bh-boot-wing--right" aria-hidden="true" />
        </>
      )}
      {variant === 'a2' && <div className="bh-boot-solid bh-boot-solid--a2" aria-hidden="true" />}
      {variant === 'a3' && <div className="bh-boot-solid bh-boot-solid--a3" aria-hidden="true" />}
      {variant === 'a4' && (
        <>
          <div className="bh-boot-solid bh-boot-solid--a4" aria-hidden="true" />
          <div className="bh-boot-lb bh-boot-lb--top" aria-hidden="true" />
          <div className="bh-boot-lb bh-boot-lb--bottom" aria-hidden="true" />
        </>
      )}

      <canvas ref={canvasRef} className="bh-boot-canvas" aria-hidden="true" />

      {variant === 'a1' && (
        <div className="bh-boot-fg bh-boot-fg--a1" aria-hidden="true">
          <div className="bh-boot-a1-left">
            <span className="bh-boot-title">{renderMaskedWord('project aic', 60, 42)}</span>
            <span className="bh-boot-character">{characterName.toUpperCase()} · BLUE HOUR</span>
          </div>
          <div className="bh-boot-a1-right">
            <p className="bh-boot-kanji" aria-hidden="true">
              {kanji}
            </p>
          </div>
          <span className="bh-boot-corner bh-boot-corner--tl" />
          <span className="bh-boot-corner bh-boot-corner--tr" />
          <span className="bh-boot-corner bh-boot-corner--bl" />
          <span className="bh-boot-corner bh-boot-corner--br" />
        </div>
      )}

      {variant === 'a2' && (
        <div className="bh-boot-fg bh-boot-fg--a2" aria-hidden="true">
          <div className="bh-boot-a2-bottom">
            <span className="bh-boot-a2-name">{renderMaskedWord(characterName, 90, 40)}</span>
            <p className="bh-boot-kanji bh-boot-kanji--a2" aria-hidden="true">
              {kanji}
            </p>
          </div>
        </div>
      )}

      {variant === 'a3' && (
        <div className="bh-boot-fg bh-boot-fg--a3" aria-hidden="true">
          <div className="bh-boot-a3-top">
            <span className="bh-boot-a3-kicker">VOICE-FIRST COMPANION · BLUE HOUR</span>
            <span className="bh-boot-a3-word">{renderMaskedWord('project aic', 90, 42)}</span>
            <p className="bh-boot-kanji bh-boot-kanji--sr" aria-hidden="true">
              {kanji}
            </p>
          </div>
          <span className="bh-boot-a3-hint">Di chuyển chuột để tương tác sóng lụa</span>
        </div>
      )}

      {variant === 'a4' && (
        <div className="bh-boot-fg bh-boot-fg--a4" aria-hidden="true">
          <div className="bh-boot-a4-mid">
            <span className="bh-boot-a4-jp">「今夜も、ゆっくり話そうね。」</span>
            <span className="bh-boot-a4-word">project aic</span>
            <p className="bh-boot-kanji bh-boot-kanji--sr" aria-hidden="true">
              {kanji}
            </p>
          </div>
        </div>
      )}

      {variant === 'a5' && (
        <div className="bh-boot-fg bh-boot-fg--a5" aria-hidden="true">
          <div className="bh-boot-a5-caption">
            <span className="bh-boot-a5-word">{renderMaskedWord('project aic', 70, 42)}</span>
            <div className="bh-boot-a5-sub">
              <span>事象の地平面</span>
              <span aria-hidden="true">·</span>
              <span className="bh-boot-a5-kanji">{kanji}</span>
            </div>
          </div>
          <span className="bh-boot-corner bh-boot-corner--tl" />
          <span className="bh-boot-corner bh-boot-corner--tr" />
          <span className="bh-boot-corner bh-boot-corner--bl" />
          <span className="bh-boot-corner bh-boot-corner--br" />
        </div>
      )}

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
                <button type="button" className="bh-boot-retry-btn" onClick={onRetry}>
                  Thử kết nối lại
                </button>
                <button type="button" className="bh-boot-skip-btn" onClick={onSkip}>
                  Bỏ qua
                </button>
              </div>
            )}
          </div>
          <div className="bh-boot-hud-right">
            <span className="bh-boot-counter">{stepLabel}</span>
            <span className="bh-boot-variant-label">{BOOT_VARIANT_LABELS[variant]}</span>
            <span ref={progressPctRef} className="bh-boot-pct">04%</span>
          </div>
        </div>
      </div>

      <div className="bh-boot-progress-track" aria-hidden="true">
        <span ref={progressFillRef} className="bh-boot-progress-fill" />
      </div>
    </div>
  );
};
