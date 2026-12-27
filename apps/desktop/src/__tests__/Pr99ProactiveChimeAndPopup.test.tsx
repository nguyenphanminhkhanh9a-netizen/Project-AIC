import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressingSetupModal } from '../components/AddressingSetupModal';
import { playGentleReminderChime } from '../lib/proactiveChime';

describe('PR #99 — Gentle Reminder Chime & Name Placeholder Cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('playGentleReminderChime returns gracefully when AudioContext is unavailable', async () => {
    const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    try {
      await expect(playGentleReminderChime()).resolves.toBeUndefined();
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
    }
  });

  it('playGentleReminderChime creates oscillators and closes AudioContext in finally', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const stopSpy = vi.fn();
    const startSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeSpy;
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: disconnectSpy,
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: disconnectSpy,
          start: startSpy,
          stop: stopSpy,
        };
      }
    }

    (window as unknown as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      const promise = playGentleReminderChime();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await promise;
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect(stopSpy).toHaveBeenCalledTimes(2);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    }
  });

  it('playGentleReminderChime aborts immediately when signal is aborted', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const controller = new AbortController();
    class FakeAudioContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeSpy;
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
      }
    }
    (window as unknown as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      const p = playGentleReminderChime({ signal: controller.signal });
      controller.abort();
      await p;
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = undefined;
    }
  });

  it('AddressingSetupModal uses neutral placeholder "Nhập tên của bạn"', () => {
    render(
      <AddressingSetupModal
        shortName="Miku"
        profile={{
          user_name: '',
          user_pronoun: 'cậu',
          assistant_pronoun: 'mình',
          ja_honorific: 'auto',
          has_configured: false,
        }}
        onSave={vi.fn().mockResolvedValue(true)}
        onDismiss={vi.fn()}
      />,
    );
    const nameInput = screen.getByLabelText('Tên của bạn (tùy chọn)');
    expect(nameInput).toHaveAttribute('placeholder', 'Nhập tên của bạn');
  });
});
