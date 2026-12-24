export type BootVariantId = 'a1' | 'a2' | 'a3' | 'a4';

export const BOOT_VARIANTS: readonly BootVariantId[] = ['a1', 'a2', 'a3', 'a4'] as const;
export const BOOT_VARIANT_STORAGE_KEY = 'aic_boot_variant_idx';

export const BOOT_VARIANT_LABELS: Record<BootVariantId, string> = {
  a1: 'MẪU 1 / 4 · RÈM ĐIỆN ẢNH',
  a2: 'MẪU 2 / 4 · NHẬT THỰC THIÊN VĂN',
  a3: 'MẪU 3 / 4 · SÓNG LỤA & NHỊP THỞ',
  a4: 'MẪU 4 / 4 · SAO BĂNG SHINKAI',
};

export function resolveBootVariantIndex(savedRaw: string | null): number {
  if (!savedRaw) {
    return 0;
  }
  const parsed = Number.parseInt(savedRaw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return parsed % BOOT_VARIANTS.length;
}

export function getBootVariantByIndex(index: number): BootVariantId {
  const safe =
    ((Math.trunc(index) % BOOT_VARIANTS.length) + BOOT_VARIANTS.length) %
    BOOT_VARIANTS.length;
  return BOOT_VARIANTS[safe];
}

export function getNextBootVariantIndex(currentIndex: number): number {
  return (resolveBootVariantIndex(String(currentIndex)) + 1) % BOOT_VARIANTS.length;
}

export interface BootCanvasController {
  setTargetProgress: (p: number) => void;
  destroy: () => void;
}

interface TieredPine {
  nx: number;
  pts: Array<[number, number]>;
  phase: number;
}

const CONSTELLATION_POINTS: ReadonlyArray<[number, number]> = [
  [-210, 42],
  [-128, -18],
  [-44, 10],
  [34, -48],
  [122, -10],
  [206, -54],
];

function buildTieredPines(
  count: number,
  minH: number,
  maxH: number,
  seed: number,
): TieredPine[] {
  let s = seed;
  const rand = () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
  const trees: TieredPine[] = [];
  for (let i = 0; i < count; i += 1) {
    const nx = (i + 0.5) / count + (rand() - 0.5) * 0.025;
    const h = minH + rand() * (maxH - minH);
    const w = h * (0.21 + rand() * 0.06);
    const tiers = 6;
    const pts: Array<[number, number]> = [[0, -h]];
    for (let k = 1; k <= tiers; k += 1) {
      const y = -h + ((h * k) / tiers) * 0.92;
      const ww = (w * k) / tiers;
      pts.push([ww, y], [ww * 0.52, y - h * 0.035]);
    }
    pts.push([w * 0.1, 4], [-w * 0.1, 4]);
    for (let k = tiers; k >= 1; k -= 1) {
      const y = -h + ((h * k) / tiers) * 0.92;
      const ww = (w * k) / tiers;
      pts.push([-ww * 0.52, y - h * 0.035], [-ww, y]);
    }
    trees.push({ nx, pts, phase: rand() * Math.PI * 2 });
  }
  return trees;
}

const A4_FAR_PINES = buildTieredPines(48, 55, 118, 7);
const A4_NEAR_PINES = buildTieredPines(26, 86, 172, 3);

function drawStarCross(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  alpha: number,
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = `rgba(244, 249, 255, ${alpha})`;
  ctx.beginPath();
  ctx.arc(0, 0, size * 0.36, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = `rgba(218, 234, 255, ${alpha * 0.85})`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(-size * 2.2, 0);
  ctx.lineTo(size * 2.2, 0);
  ctx.moveTo(0, -size * 2.2);
  ctx.lineTo(0, size * 2.2);
  ctx.stroke();
  ctx.restore();
}

export function startBootCanvasEngine(
  canvas: HTMLCanvasElement,
  variant: BootVariantId,
  options: { coreLabel: string; onProgressPercent?: (pct: number) => void },
): BootCanvasController {
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }

  if (!ctx || reducedMotion || typeof window === 'undefined') {
    return {
      setTargetProgress: (p: number) => {
        options.onProgressPercent?.(Math.round(Math.max(0, Math.min(1, p)) * 100));
      },
      destroy: () => {},
    };
  }

  let width = window.innerWidth || 1280;
  let height = window.innerHeight || 720;
  let targetProgress = 0.34;
  let displayProgress = 0.04;
  let lastReportedPct = 4;
  let rafId = 0;
  let destroyed = false;
  let lastTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let t = 0;
  let angleOuter = 0;
  let angleMid = 0;

  const mouse = { x: width / 2, y: height / 2, tx: width / 2, ty: height / 2 };

  const particles = Array.from({ length: 90 }, (_, i) => {
    const depth = i < 42 ? 0.35 : i < 78 ? 0.72 : 1.15;
    return {
      x: Math.random(),
      y: Math.random(),
      r: (0.6 + Math.random() * 1.6) * depth,
      vy: (0.00028 + Math.random() * 0.00055) * depth,
      vx: (Math.random() - 0.5) * 0.00022 * depth,
      phase: Math.random() * Math.PI * 2,
      a: (0.22 + Math.random() * 0.55) * (depth > 1 ? 0.55 : 1),
      depth,
    };
  });

  const meteors = [
    { x: 0.78, y: 0.14, vx: -0.0072, vy: 0.0044, life: 15, max: 115, wait: 0, curve: 0.000018 },
    { x: 0.92, y: 0.25, vx: -0.0085, vy: 0.0048, life: 0, max: 95, wait: 68, curve: 0.000015 },
    { x: 0.62, y: 0.1, vx: -0.0066, vy: 0.0042, life: 0, max: 105, wait: 130, curve: 0.000016 },
  ];
  const meteorSparks: Array<{
    x: number;
    y: number;
    vx: number;
    vy: number;
    life: number;
    max: number;
  }> = [];

  const resize = () => {
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = Math.max(1, window.innerWidth || 1280);
    height = Math.max(1, window.innerHeight || 720);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const handleMouseMove = (e: MouseEvent) => {
    mouse.tx = e.clientX;
    mouse.ty = e.clientY;
  };

  resize();
  window.addEventListener('resize', resize);
  window.addEventListener('mousemove', handleMouseMove, { passive: true });

  const frame = (now: number) => {
    if (destroyed || !ctx) {
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
    lastTs = now;
    t += dt;

    const ceiling =
      targetProgress >= 0.96
        ? 1.0
        : targetProgress >= 0.9
          ? 0.95
          : targetProgress >= 0.65
            ? 0.78
            : 0.44;
    let nextProgress = displayProgress;
    if (displayProgress < targetProgress - 0.005) {
      const damp = 1 - Math.exp(-dt * 3.4);
      nextProgress = displayProgress + (targetProgress - displayProgress) * damp;
    } else if (displayProgress < ceiling) {
      const creep = 1 - Math.exp(-dt * 0.28);
      nextProgress = displayProgress + (ceiling - displayProgress) * creep;
    }
    displayProgress = Math.max(displayProgress, Math.min(ceiling, nextProgress));
    const p = Math.max(0, Math.min(1, displayProgress));
    const pct = Math.max(lastReportedPct, Math.round(p * 100));
    lastReportedPct = pct;
    options.onProgressPercent?.(pct);

    const mouseDamp = 1 - Math.exp(-dt * 5.0);
    mouse.x += (mouse.tx - mouse.x) * mouseDamp;
    mouse.y += (mouse.ty - mouse.y) * mouseDamp;
    const mxNorm = mouse.x / width - 0.5;
    const myNorm = mouse.y / height - 0.5;

    ctx.clearRect(0, 0, width, height);

    if (variant === 'a1') {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const mistX = width * 0.5 + Math.sin(t * 0.45) * 60 + mxNorm * -24;
      const mistY = height * 0.5 + Math.cos(t * 0.35) * 28 + myNorm * -18;
      const mg = ctx.createRadialGradient(
        mistX,
        mistY,
        10,
        mistX,
        mistY,
        Math.min(width, height) * 0.46,
      );
      mg.addColorStop(0, 'rgba(156, 188, 236, 0.11)');
      mg.addColorStop(0.55, 'rgba(92, 124, 178, 0.04)');
      mg.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = mg;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();

      for (const f of particles) {
        f.y += f.vy * (dt * 60);
        f.x += (f.vx + Math.sin(t * 0.8 + f.phase) * 0.00018) * (dt * 60);
        if (f.y > 1.03) {
          f.y = -0.03;
          f.x = Math.random();
        }
        if (f.x < -0.03) f.x = 1.03;
        if (f.x > 1.03) f.x = -0.03;
        const px = f.x * width + mxNorm * -18 * f.depth;
        const py = f.y * height + myNorm * -12 * f.depth;
        const twinkle = 0.65 + 0.35 * Math.sin(t * 2.1 + f.phase);
        ctx.beginPath();
        ctx.arc(px, py, f.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(222, 234, 250, ${f.a * twinkle})`;
        ctx.fill();
      }

      const seamX = width * 0.5;
      ctx.strokeStyle = 'rgba(236, 239, 244, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(seamX, 0);
      ctx.lineTo(seamX, height);
      ctx.stroke();

      const riseTop = height * (1 - p);
      const rg = ctx.createLinearGradient(seamX, height, seamX, riseTop);
      rg.addColorStop(0, 'rgba(186, 210, 248, 0.15)');
      rg.addColorStop(0.85, 'rgba(236, 244, 255, 0.85)');
      rg.addColorStop(1, '#ffffff');
      ctx.strokeStyle = rg;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(seamX, height);
      ctx.lineTo(seamX, riseTop);
      ctx.stroke();

      const sweepY = (((t * 0.38) % 1.3) - 0.15) * height;
      const sg = ctx.createLinearGradient(seamX, sweepY - 120, seamX, sweepY + 120);
      sg.addColorStop(0, 'rgba(255, 255, 255, 0)');
      sg.addColorStop(0.5, 'rgba(236, 246, 255, 0.88)');
      sg.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.strokeStyle = sg;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(seamX, sweepY - 120);
      ctx.lineTo(seamX, sweepY + 120);
      ctx.stroke();
      drawStarCross(ctx, seamX, riseTop, 4.5, 0.85);
    } else if (variant === 'a2') {
      const cx = width * 0.5 + mxNorm * -14;
      const cy = height * 0.45 + myNorm * -10;

      for (const f of particles) {
        f.y += f.vy * 0.5 * (dt * 60);
        if (f.y > 1.03) {
          f.y = -0.03;
          f.x = Math.random();
        }
        const tw = 0.45 + 0.55 * Math.sin(t * 2.4 + f.phase);
        ctx.beginPath();
        ctx.arc(f.x * width, f.y * height, f.r * 0.9, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(218, 232, 250, ${f.a * tw})`;
        ctx.fill();
      }

      const velBoost = 0.65 + p * 0.9 + Math.sin(t * 1.1) * 0.18;
      angleOuter += dt * 0.16 * velBoost;
      angleMid -= dt * 0.28 * velBoost;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const coronaR = 135 + p * 65 + Math.sin(t * 1.8) * 10;
      const cg = ctx.createRadialGradient(cx, cy, 42, cx, cy, coronaR);
      cg.addColorStop(0, `rgba(214, 232, 255, ${0.14 + p * 0.22})`);
      cg.addColorStop(0.45, `rgba(148, 182, 232, ${0.06 + p * 0.08})`);
      cg.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(cx, cy, coronaR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-0.28 + Math.sin(t * 0.4) * 0.05);
      ctx.scale(1, 0.34);
      ctx.strokeStyle = 'rgba(202, 222, 250, 0.22)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(0, 0, 178, 0, Math.PI * 2);
      ctx.stroke();
      const satA = t * 1.05;
      drawStarCross(ctx, Math.cos(satA) * 178, Math.sin(satA) * 178, 4, 0.95);
      ctx.restore();

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angleOuter);
      ctx.setLineDash([2, 10]);
      ctx.strokeStyle = 'rgba(236, 239, 244, 0.22)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, 156, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      drawStarCross(ctx, 156, 0, 3.8, 0.92);
      ctx.restore();

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angleMid);
      ctx.setLineDash([34, 18, 6, 18]);
      ctx.strokeStyle = 'rgba(196, 218, 248, 0.34)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(0, 0, 122, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#d4e5ff';
      ctx.beginPath();
      ctx.arc(0, -122, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.translate(cx, cy);
      ctx.strokeStyle = 'rgba(236, 239, 244, 0.1)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, 94, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = '#f2f6fc';
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      const tipA = -Math.PI / 2 + Math.PI * 2 * p;
      ctx.beginPath();
      ctx.arc(0, 0, 94, -Math.PI / 2, tipA);
      ctx.stroke();
      drawStarCross(ctx, Math.cos(tipA) * 94, Math.sin(tipA) * 94, 4.5, 1);
      ctx.restore();

      const moonR = 54;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, moonR, 0, Math.PI * 2);
      ctx.clip();
      const mg = ctx.createRadialGradient(cx - 16, cy - 16, 4, cx, cy, moonR * 1.15);
      mg.addColorStop(0, '#ffffff');
      mg.addColorStop(0.55, '#d0deef');
      mg.addColorStop(1, '#7c94b8');
      ctx.fillStyle = mg;
      ctx.fillRect(cx - moonR, cy - moonR, moonR * 2, moonR * 2);
      const shOffset = 18 + p * 108;
      ctx.fillStyle = '#070c16';
      ctx.beginPath();
      ctx.arc(cx - shOffset, cy - shOffset * 0.25, moonR * 1.03, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = 'rgba(236, 242, 252, 0.38)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, moonR, 0, Math.PI * 2);
      ctx.stroke();

      const barCount = 16;
      const bw = 2;
      const gap = 5;
      const totalW = barCount * bw + (barCount - 1) * gap;
      const baseY = Math.min(height - 84, cy + 278);
      for (let i = 0; i < barCount; i += 1) {
        const norm = (i / (barCount - 1)) * 2 - 1;
        const env = Math.cos(norm * Math.PI * 0.5);
        const h =
          3 +
          (Math.sin(t * 4.2 + i * 0.65) * 0.5 + 0.5) * 14 * env +
          (Math.cos(t * 2.7 - i * 0.4) * 0.5 + 0.5) * 6 * env;
        ctx.fillStyle = `rgba(222, 234, 250, ${0.35 + env * 0.55})`;
        ctx.fillRect(cx - totalW / 2 + i * (bw + gap), baseY - h / 2, bw, h);
      }
    } else if (variant === 'a3') {
      const cx = width * 0.5;
      const cy = height * 0.51;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let r = 0; r < 7; r += 1) {
        const yBase = cy + (r - 3) * 14;
        const amp = (28 + r * 7) * (0.75 + p * 0.35);
        const freq = 0.0024 + r * 0.00045;
        const spd = (r % 2 === 0 ? 1 : -0.85) * (1.1 + r * 0.14);

        ctx.beginPath();
        for (let x = 0; x <= width; x += 10) {
          const env = Math.sin((x / width) * Math.PI);
          const dMouse = x - mouse.x;
          const mPull =
            Math.exp(-(dMouse * dMouse) / (260 * 260)) * (mouse.y - yBase) * 0.28;
          const w1 = Math.sin(x * freq + t * spd + r) * amp;
          const w2 = Math.cos(x * freq * 1.7 - t * spd * 0.7) * (amp * 0.42);
          const y = yBase + (w1 + w2) * env * env + mPull * env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        const g = ctx.createLinearGradient(0, 0, width, 0);
        g.addColorStop(0, 'rgba(130, 168, 224, 0)');
        g.addColorStop(
          0.5,
          r < 3 ? 'rgba(186, 214, 252, 0.09)' : 'rgba(140, 174, 228, 0.065)',
        );
        g.addColorStop(1, 'rgba(130, 168, 224, 0)');
        ctx.strokeStyle = g;
        ctx.lineWidth = 22 + r * 3;
        ctx.lineCap = 'round';
        ctx.stroke();

        ctx.strokeStyle =
          r === 3
            ? 'rgba(244, 248, 255, 0.62)'
            : `rgba(202, 222, 250, ${0.14 + (r % 3) * 0.09})`;
        ctx.lineWidth = r === 3 ? 1.5 : 1.0;
        ctx.stroke();
      }

      for (let k = 0; k < 4; k += 1) {
        const rp = (t * 0.32 + k * 0.25) % 1;
        const eased = 1 - Math.pow(1 - rp, 3);
        const rad = 36 + eased * 220;
        const alpha = (1 - rp) * (1 - rp) * 0.42;
        ctx.strokeStyle = `rgba(214, 232, 255, ${alpha})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

      for (const f of particles) {
        f.y -= f.vy * 0.65 * (dt * 60);
        f.x += Math.sin(t * 1.1 + f.phase) * 0.00025 * (dt * 60);
        if (f.y < -0.03) {
          f.y = 1.03;
          f.x = Math.random();
        }
        ctx.beginPath();
        ctx.arc(f.x * width, f.y * height, f.r * 1.05, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(218, 234, 255, ${f.a * 0.72})`;
        ctx.fill();
      }

      const orbR = 34 + Math.sin(t * 2.2) * 3;
      const og = ctx.createRadialGradient(cx - 8, cy - 8, 2, cx, cy, orbR * 2.4);
      og.addColorStop(0, '#ffffff');
      og.addColorStop(0.32, '#d4e2f6');
      og.addColorStop(0.5, 'rgba(176, 204, 244, 0.22)');
      og.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = og;
      ctx.beginPath();
      ctx.arc(cx, cy, orbR * 2.4, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#080c14';
      ctx.font = '500 19px "Shippori Mincho", serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(options.coreLabel, cx, cy + 1);
    } else if (variant === 'a4') {
      const hg = ctx.createRadialGradient(
        width * 0.5,
        height * 0.86,
        20,
        width * 0.5,
        height * 0.86,
        width * 0.55,
      );
      hg.addColorStop(0, 'rgba(154, 184, 228, 0.2)');
      hg.addColorStop(0.6, 'rgba(72, 102, 152, 0.07)');
      hg.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = hg;
      ctx.fillRect(0, 0, width, height);

      for (const f of particles) {
        const tw = 0.35 + 0.65 * Math.sin(t * 2.6 + f.phase);
        ctx.beginPath();
        ctx.arc(f.x * width, f.y * height * 0.84, f.r * 0.85, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(228, 238, 252, ${f.a * tw})`;
        ctx.fill();
      }

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const m of meteors) {
        if (m.wait > 0) {
          m.wait -= dt * 60;
          continue;
        }
        m.life += dt * 60;
        const mp = m.life / m.max;
        const x = (m.x + m.vx * m.life) * width;
        const y = (m.y + m.vy * m.life + m.curve * m.life * m.life) * height;
        const alpha = Math.sin(mp * Math.PI);
        const tailX = x - m.vx * 22 * width;
        const tailY = y - (m.vy + 2 * m.curve * m.life) * 22 * height;
        const grad = ctx.createLinearGradient(x, y, tailX, tailY);
        grad.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
        grad.addColorStop(0.28, `rgba(196, 224, 255, ${alpha * 0.72})`);
        grad.addColorStop(1, 'rgba(140, 180, 240, 0)');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(tailX, tailY);
        ctx.stroke();
        drawStarCross(ctx, x, y, 5.2, alpha);

        if (Math.random() < 0.45 && alpha > 0.25) {
          meteorSparks.push({
            x,
            y,
            vx: (Math.random() - 0.5) * 14,
            vy: 8 + Math.random() * 14,
            life: 0,
            max: 0.7 + Math.random() * 0.5,
          });
        }
        if (m.life >= m.max) {
          m.life = 0;
          m.wait = 45 + Math.random() * 85;
          m.x = 0.58 + Math.random() * 0.38;
          m.y = 0.13 + Math.random() * 0.18;
        }
      }
      for (let i = meteorSparks.length - 1; i >= 0; i -= 1) {
        const s = meteorSparks[i];
        s.life += dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        if (s.life >= s.max) {
          meteorSparks.splice(i, 1);
          continue;
        }
        const a = (1 - s.life / s.max) * 0.7;
        ctx.fillStyle = `rgba(220, 236, 255, ${a})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      const cBaseX = width * 0.5 + mxNorm * -10;
      const cBaseY = height * 0.36 + myNorm * -6;
      const totalSegs = CONSTELLATION_POINTS.length - 1;
      const segProgress = p * totalSegs;

      ctx.strokeStyle = 'rgba(214, 230, 252, 0.52)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < totalSegs; i += 1) {
        if (segProgress <= i) break;
        const frac = Math.min(1, segProgress - i);
        const [x1, y1] = CONSTELLATION_POINTS[i];
        const [x2, y2] = CONSTELLATION_POINTS[i + 1];
        if (i === 0) ctx.moveTo(cBaseX + x1, cBaseY + y1);
        ctx.lineTo(cBaseX + x1 + (x2 - x1) * frac, cBaseY + y1 + (y2 - y1) * frac);
      }
      ctx.stroke();

      CONSTELLATION_POINTS.forEach(([ox, oy], idx) => {
        const lit = segProgress >= idx - 0.05;
        const pulse = lit ? 0.78 + 0.22 * Math.sin(t * 3 + idx) : 0.22;
        const sz = lit ? 4.4 : 2.2;
        drawStarCross(ctx!, cBaseX + ox, cBaseY + oy, sz, pulse);
      });

      const baseY = height * 0.9;

      ctx.fillStyle = 'rgba(19, 31, 52, 0.55)';
      ctx.beginPath();
      ctx.moveTo(0, baseY);
      for (let x = 0; x <= width; x += 24) {
        const nx = x / width;
        const ridge = Math.sin(nx * 5.2 + 0.6) * 28 + Math.cos(nx * 11.4) * 12 + 44;
        ctx.lineTo(x, baseY - ridge);
      }
      ctx.lineTo(width, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      ctx.fill();

      const drawTieredForest = (
        trees: TieredPine[],
        color: string,
        parallax: number,
        swayAmp: number,
        blurPx: number,
      ) => {
        ctx!.save();
        if (blurPx > 0) ctx!.filter = `blur(${blurPx}px)`;
        ctx!.fillStyle = color;
        ctx!.beginPath();
        for (const tr of trees) {
          const tx = tr.nx * width + mxNorm * parallax;
          const sway = Math.sin(t * 0.65 + tr.phase) * swayAmp;
          const pts = tr.pts;
          ctx!.moveTo(tx + pts[0][0] + sway, baseY + pts[0][1]);
          for (let j = 1; j < pts.length; j += 1) {
            const topRatio = Math.max(0, -pts[j][1] / 160);
            ctx!.lineTo(tx + pts[j][0] + sway * topRatio, baseY + pts[j][1]);
          }
          ctx!.closePath();
        }
        ctx!.rect(0, baseY - 2, width, height - baseY + 10);
        ctx!.fill();
        ctx!.restore();
      };

      drawTieredForest(A4_FAR_PINES, 'rgba(22, 35, 56, 0.68)', -8, 1.0, 1.8);

      const mistDrift = Math.sin(t * 0.4) * 35;
      const vm = ctx.createRadialGradient(
        width * 0.5 + mistDrift,
        baseY - 10,
        12,
        width * 0.5 + mistDrift,
        baseY - 10,
        width * 0.48,
      );
      vm.addColorStop(0, 'rgba(138, 166, 206, 0.22)');
      vm.addColorStop(0.45, 'rgba(84, 110, 148, 0.08)');
      vm.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = vm;
      ctx.fillRect(0, 0, width, height);

      drawTieredForest(A4_NEAR_PINES, 'rgba(8, 14, 24, 0.94)', -16, 1.6, 0.6);

      const bm = ctx.createLinearGradient(0, baseY - 65, 0, baseY + 6);
      bm.addColorStop(0, 'rgba(7, 12, 22, 0)');
      bm.addColorStop(1, 'rgba(5, 9, 17, 0.86)');
      ctx.fillStyle = bm;
      ctx.fillRect(0, baseY - 65, width, 72);
    }

    rafId = window.requestAnimationFrame(frame);
  };

  rafId = window.requestAnimationFrame(frame);

  return {
    setTargetProgress: (p: number) => {
      targetProgress = Math.max(0, Math.min(1, p));
    },
    destroy: () => {
      destroyed = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener('resize', resize);
      window.removeEventListener('mousemove', handleMouseMove);
    },
  };
}
