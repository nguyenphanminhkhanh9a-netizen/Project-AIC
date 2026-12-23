import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FloatingToastBanner,
  ToastProvider,
  ToastViewport,
} from '../components/FloatingToast';

afterEach(() => {
  vi.useRealTimers();
});

describe('PR #44: Unified FloatingToast & Zero-Emoji Guard', () => {
  it('renders FloatingToast in top-right viewport, pauses on hover, and auto-dismisses', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    const onUndo = vi.fn();

    const { container } = render(
      <ToastProvider>
        <ToastViewport />
        <FloatingToastBanner
          toastId="test-toast"
          variant="success"
          title="Đã cập nhật ảnh Mặc định cho biểu cảm Vui vẻ"
          subtitle="Sẵn sàng hiển thị trên Sân khấu"
          action={{ label: 'Hoàn tác (3)', onClick: onUndo, icon: 'undo' }}
          onDismiss={onDismiss}
        />
      </ToastProvider>,
    );

    const viewport = container.querySelector('.floating-toast-viewport');
    expect(viewport).toBeTruthy();
    const statusEl = screen.getByRole('status');
    expect(statusEl).toHaveTextContent('Đã cập nhật ảnh Mặc định cho biểu cảm Vui vẻ');
    expect(container.querySelector('.floating-toast-ring-dot--success')).toBeTruthy();
    expect(container.querySelector('.floating-toast-progress')).toBeNull();

    // Hovering pauses auto-dismiss timer
    fireEvent.mouseEnter(statusEl);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Mouse leave resumes 4500ms timer
    fireEvent.mouseLeave(statusEl);
    act(() => {
      vi.advanceTimersByTime(4500);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('contains zero OS emojis in FloatingToast.tsx and CharactersPanel.tsx', () => {
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const toastSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/FloatingToast.tsx'),
      'utf-8',
    );
    const charsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/CharactersPanel.tsx'),
      'utf-8',
    );
    expect(emojiPattern.test(toastSrc)).toBe(false);
    expect(emojiPattern.test(charsSrc)).toBe(false);
  });

  it('does not prematurely dismiss toast under React.StrictMode or inline action re-renders', () => {
    const onDismiss = vi.fn();
    const onUndo = vi.fn();

    const { rerender } = render(
      <React.StrictMode>
        <ToastProvider>
          <ToastViewport />
          <FloatingToastBanner
            toastId="strict-toast"
            variant="success"
            title="Đã cập nhật ảnh"
            action={{ label: 'Hoàn tác (2)', onClick: onUndo, icon: 'undo' }}
            onDismiss={onDismiss}
          />
        </ToastProvider>
      </React.StrictMode>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Đã cập nhật ảnh');
    expect(onDismiss).not.toHaveBeenCalled();

    // Re-render with a fresh inline action object reference
    rerender(
      <React.StrictMode>
        <ToastProvider>
          <ToastViewport />
          <FloatingToastBanner
            toastId="strict-toast"
            variant="success"
            title="Đã cập nhật ảnh"
            action={{ label: 'Hoàn tác (2)', onClick: () => onUndo(), icon: 'undo' }}
            onDismiss={onDismiss}
          />
        </ToastProvider>
      </React.StrictMode>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('Đã cập nhật ảnh');
    expect(screen.getByRole('button', { name: 'Hoàn tác (2)' })).toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
