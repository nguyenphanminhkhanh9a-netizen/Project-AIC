import React, { useEffect, useRef } from 'react';

interface BlueHourSnowCanvasProps {
  active: boolean;
}

interface Flake {
  x: number;
  y: number;
  r: number;
  vy: number;
  phase: number;
}

export const BlueHourSnowCanvas: React.FC<BlueHourSnowCanvasProps> = ({ active }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !active) {
      return;
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) {
      return;
    }

    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
      return;
    }

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) {
      return;
    }

    let width = window.innerWidth || 1280;
    let height = window.innerHeight || 720;
    const resize = () => {
      width = window.innerWidth || 1280;
      height = window.innerHeight || 720;
      canvas.width = width;
      canvas.height = height;
    };
    resize();

    const flakes: Flake[] = Array.from({ length: 85 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      r: Math.random() * 1.4 + 0.35,
      vy: Math.random() * 0.32 + 0.12,
      phase: Math.random() * Math.PI * 2,
    }));

    let rafId = 0;
    let running = !document.hidden;

    const tick = () => {
      if (!running || !ctx) {
        return;
      }
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(232, 238, 248, 0.44)';
      for (const flake of flakes) {
        ctx.beginPath();
        ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
        ctx.fill();
        flake.y += flake.vy;
        flake.phase += 0.004;
        flake.x += Math.sin(flake.phase) * 0.18;
        if (flake.y > height + 4) {
          flake.y = -4;
          flake.x = Math.random() * width;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const handleVisibility = () => {
      running = !document.hidden;
      if (running) {
        rafId = window.requestAnimationFrame(tick);
      } else if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', handleVisibility);
    if (running) {
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      running = false;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [active]);

  if (!active) {
    return null;
  }

  return <canvas ref={canvasRef} className="bh-snow-canvas" aria-hidden="true" />;
};
