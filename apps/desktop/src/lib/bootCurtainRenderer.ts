export type BootVariantId = 'a1' | 'a2' | 'a3' | 'a4' | 'a5';

export const BOOT_VARIANTS: readonly BootVariantId[] = ['a1', 'a2', 'a3', 'a4', 'a5'] as const;
export const BOOT_VARIANT_STORAGE_KEY = 'aic_boot_variant_idx';

export const BOOT_VARIANT_LABELS: Record<BootVariantId, string> = {
  a1: 'MẪU 1 / 5 · RÈM ĐIỆN ẢNH',
  a2: 'MẪU 2 / 5 · NHẬT THỰC THIÊN VĂN',
  a3: 'MẪU 3 / 5 · SÓNG LỤA & NHỊP THỞ',
  a4: 'MẪU 4 / 5 · SAO BĂNG SHINKAI',
  a5: 'MẪU 5 / 5 · CHÂN TRỜI SỰ KIỆN',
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
  triggerReveal?: () => void;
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

interface A5Star {
  x: number;
  y: number;
  r: number;
  phase: number;
  twinkle: number;
  depth: number;
  blueBias: number;
}

interface A5DiskArc {
  radiusNorm: number;
  angle: number;
  arcLen: number;
  speed: number;
  width: number;
  alpha: number;
  yOffset: number;
  band: number;
}

interface A5InfallParticle {
  angle: number;
  radiusNorm: number;
  infallSpeed: number;
  size: number;
  phase: number;
}

const A5_PORTAL_REVEAL_MS = 740;

function drawSafeEllipse(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  rotation: number,
  startAngle: number,
  endAngle: number,
  counterclockwise?: boolean,
): void {
  if (typeof ctx.ellipse === 'function') {
    ctx.ellipse(x, y, rx, ry, rotation, startAngle, endAngle, counterclockwise);
    return;
  }
  ctx.save();
  ctx.translate(x, y);
  if (rotation !== 0) ctx.rotate(rotation);
  ctx.scale(1, ry / Math.max(0.001, rx));
  ctx.arc(0, 0, rx, startAngle, endAngle, counterclockwise);
  ctx.restore();
}

function a5PlasmaColor(band: number, dopplerFactor: number, a: number): string {
  const hot = Math.min(1, dopplerFactor);
  const r = Math.round((246 - band * 150) * (0.68 + 0.32 * hot));
  const g = Math.round((250 - band * 96) * (0.76 + 0.24 * hot));
  const b = Math.round(255 - band * 26);
  return `rgba(${r},${g},${b},${a})`;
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
      triggerReveal: () => {},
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

  // Lazy-init a5 (Gargantua Băng Bạc) resources ONLY when variant === 'a5'
  // so a1..a4 never allocate offscreen canvases or invoke getContext('2d') twice.
  let a5Stars: A5Star[] = [];
  let a5DiskArcs: A5DiskArc[] = [];
  let a5InfallParticles: A5InfallParticle[] = [];
  let a5GlowCanvas: HTMLCanvasElement | null = null;
  let a5RevealActive = false;
  let a5RevealElapsedMs = 0;
  let a5IgnitionFlash = 0;

  let a5RandState = 42089;
  const a5Rand = () => {
    a5RandState = (a5RandState * 1664525 + 1013904223) >>> 0;
    return a5RandState / 0x100000000;
  };

  if (variant === 'a5') {
    a5Stars = Array.from({ length: 180 }, () => ({
      x: a5Rand(),
      y: a5Rand(),
      r: 0.45 + a5Rand() * 1.45,
      phase: a5Rand() * Math.PI * 2,
      twinkle: 0.7 + a5Rand() * 2.1,
      depth: 0.25 + a5Rand() * 1.0,
      blueBias: a5Rand(),
    }));

    a5DiskArcs = Array.from({ length: 148 }, (_, i) => {
      const band = Math.pow(i / 148, 0.85);
      const radiusNorm = 1.14 + band * 2.48;
      return {
        radiusNorm,
        angle: a5Rand() * Math.PI * 2,
        arcLen: 0.22 + a5Rand() * 0.92,
        speed: (0.28 + 1.05 / Math.pow(radiusNorm, 1.38)) * (0.86 + a5Rand() * 0.28),
        width: 0.55 + (1 - band) * 2.45 + a5Rand() * 0.75,
        alpha: 0.12 + (1 - band) * 0.46 + a5Rand() * 0.18,
        yOffset: (a5Rand() - 0.5) * 0.055 * (1 - band * 0.35),
        band,
      };
    });

    a5InfallParticles = Array.from({ length: 38 }, () => ({
      angle: a5Rand() * Math.PI * 2,
      radiusNorm: 1.35 + a5Rand() * (4.1 - 1.35),
      infallSpeed: 0.16 + a5Rand() * (0.4 - 0.16),
      size: 0.75 + a5Rand() * (2.2 - 0.75),
      phase: a5Rand() * Math.PI * 2,
    }));

    if (typeof document !== 'undefined') {
      try {
        const off = document.createElement('canvas');
        off.width = 512;
        off.height = 512;
        const offCtx = off.getContext('2d');
        if (offCtx) {
          const c = 256;
          const g = offCtx.createRadialGradient(c, c, 512 * 0.14, c, c, 512 * 0.49);
          g.addColorStop(0.0, 'rgba(208, 232, 255, 0.42)');
          g.addColorStop(0.24, 'rgba(110, 162, 232, 0.22)');
          g.addColorStop(0.55, 'rgba(32, 66, 128, 0.08)');
          g.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
          offCtx.fillStyle = g;
          offCtx.fillRect(0, 0, 512, 512);
          a5GlowCanvas = off;
        }
      } catch {
        a5GlowCanvas = null;
      }
    }
  }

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
    } else if (variant === 'a5') {
      // Event Horizon · Gargantua Băng Bạc (0 spacetime grid, 0 ctx.filter)
      const cx = width * 0.5 + mxNorm * 32;
      const cy = height * 0.43 + myNorm * 24;
      const R = Math.min(width, height) * 0.145;
      const tilt = -0.13 + mxNorm * 0.11;
      const flatY = 0.185 + myNorm * 0.064;

      a5IgnitionFlash = Math.max(0, a5IgnitionFlash - dt * 1.65);

      let portalProgress = 0;
      let warpStrength = 0;
      if (a5RevealActive) {
        a5RevealElapsedMs += dt * 1000;
        if (a5RevealElapsedMs >= A5_PORTAL_REVEAL_MS) {
          // Keep canvas cleared until React unmounts at REVEAL_DURATION_MS = 760
          rafId = window.requestAnimationFrame(frame);
          return;
        }
        const raw = Math.min(1, a5RevealElapsedMs / A5_PORTAL_REVEAL_MS);
        portalProgress =
          raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
        warpStrength = Math.sin(Math.min(1, raw * 1.15) * Math.PI);
      }

      // Layer 1: Deep space radial backdrop + slow-drifting nebula mist (NO spacetime grid)
      const bg = ctx.createRadialGradient(
        cx,
        cy,
        12,
        cx,
        cy,
        Math.max(width, height) * 0.78,
      );
      bg.addColorStop(0, '#0b162a');
      bg.addColorStop(0.52, '#050a14');
      bg.addColorStop(1, '#020409');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      const nebX = cx + Math.sin(t * 0.18) * width * 0.08;
      const nebY = cy + Math.cos(t * 0.14) * height * 0.06;
      const neb = ctx.createRadialGradient(
        nebX,
        nebY,
        24,
        nebX,
        nebY,
        Math.max(width, height) * 0.52,
      );
      neb.addColorStop(0, 'rgba(46, 86, 152, 0.12)');
      neb.addColorStop(0.55, 'rgba(24, 48, 96, 0.05)');
      neb.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = neb;
      ctx.fillRect(0, 0, width, height);

      // Layer 2: Real-time Einstein Star Lensing (+ warp streaks during Portal Dive)
      const einsteinR2 = R * R * 1.48;
      ctx.save();
      for (const s of a5Stars) {
        const baseX =
          (((s.x * width - mxNorm * 40 * s.depth + t * 2.2 * s.depth) % width) + width) %
          width;
        const baseY =
          (((s.y * height - myNorm * 28 * s.depth) % height) + height) % height;
        const dx = baseX - cx;
        const dy = baseY - cy;
        const dist = Math.hypot(dx, dy) || 0.001;
        const ux = dx / dist;
        const uy = dy / dist;

        let drawX = baseX;
        let drawY = baseY;
        let stretch = 0;
        let magBoost = 1;
        if (dist > R * 0.45 && dist < R * 4.4) {
          const safeD = Math.max(dist, R * 0.72);
          const deflect = Math.min(R * 0.92, einsteinR2 / safeD);
          drawX = cx + dx * (1 + deflect / safeD);
          drawY = cy + dy * (1 + deflect / safeD);
          const proximity = Math.max(0, 1 - (dist - R * 0.9) / (R * 2.2));
          stretch = proximity * proximity * 9.5;
          magBoost = 1 + proximity * 0.9;
        }

        const twinkle = 0.24 + 0.5 * (0.5 + 0.5 * Math.sin(t * s.twinkle + s.phase));
        const alpha = Math.min(0.95, twinkle * magBoost);
        const col =
          s.blueBias > 0.35
            ? `rgba(216, 234, 255, ${alpha})`
            : `rgba(240, 244, 252, ${alpha * 0.9})`;

        if (warpStrength > 0.01) {
          const shift = warpStrength * dist * 0.22;
          const streakLen = warpStrength * (24 + dist * 0.38) * s.depth;
          ctx.strokeStyle = col;
          ctx.lineWidth = Math.max(0.8, s.r * (1 + warpStrength * 0.5));
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(drawX + ux * shift, drawY + uy * shift);
          ctx.lineTo(drawX + ux * (shift + streakLen), drawY + uy * (shift + streakLen));
          ctx.stroke();
        } else if (stretch > 1.2) {
          const tx = -uy * stretch * 0.5;
          const ty = ux * stretch * 0.5;
          ctx.strokeStyle = col;
          ctx.lineWidth = s.r * 1.15;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(drawX - tx, drawY - ty);
          ctx.lineTo(drawX + tx, drawY + ty);
          ctx.stroke();
        } else {
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(drawX, drawY, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();

      // Advance Keplerian disk arcs and spiral infall particles
      const speedMult = 0.85 + p * 0.85 + portalProgress * 2.2;
      for (const arc of a5DiskArcs) {
        arc.angle = (arc.angle + arc.speed * speedMult * dt) % (Math.PI * 2);
      }
      for (const pt of a5InfallParticles) {
        pt.angle +=
          dt * (0.65 + 1.85 / Math.pow(Math.max(1.02, pt.radiusNorm), 1.45)) * speedMult;
        pt.radiusNorm -= pt.infallSpeed * dt * (0.9 + p * 0.6);
        if (pt.radiusNorm <= 1.04) {
          pt.radiusNorm = 2.7 + a5Rand() * 1.5;
          pt.angle = a5Rand() * Math.PI * 2;
        }
      }

      // Layer 3: Glow sprite + Lensed upper/lower arches + Back half of disk
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1 + portalProgress * 0.38, 1 + portalProgress * 0.38);
      ctx.rotate(tilt);
      ctx.globalCompositeOperation = 'lighter';

      ctx.save();
      const glowAlpha = Math.min(1, 0.68 + p * 0.24 + a5IgnitionFlash * 0.32);
      ctx.globalAlpha = glowAlpha;
      const glowSize = R * 8.4;
      if (a5GlowCanvas && typeof ctx.drawImage === 'function') {
        ctx.drawImage(a5GlowCanvas, -glowSize * 0.5, -glowSize * 0.5, glowSize, glowSize);
      } else {
        const fbGlow = ctx.createRadialGradient(0, 0, R * 1.176, 0, 0, R * 4.116);
        fbGlow.addColorStop(0.0, 'rgba(208, 232, 255, 0.42)');
        fbGlow.addColorStop(0.24, 'rgba(110, 162, 232, 0.22)');
        fbGlow.addColorStop(0.55, 'rgba(32, 66, 128, 0.08)');
        fbGlow.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = fbGlow;
        ctx.beginPath();
        ctx.arc(0, 0, R * 4.116, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      ctx.globalAlpha = 1;

      // Upper & lower gravitationally lensed Einstein arches hugging the black core (5 soft passes)
      const rScale = R / 78;
      const shimmer = 0.94 + 0.06 * Math.sin(t * 1.8);
      const domePasses: ReadonlyArray<[number, number]> = [
        [28, 0.11],
        [18, 0.18],
        [10, 0.28],
        [4.5, 0.44],
        [1.8, 0.72],
      ];
      for (const [lw, a] of domePasses) {
        const gTop = ctx.createLinearGradient(-R * 1.5, -R, R * 1.5, -R);
        gTop.addColorStop(0.0, 'rgba(72,126,210,0)');
        gTop.addColorStop(0.26, `rgba(244,250,255,${Math.min(1, a * 1.08 * shimmer)})`);
        gTop.addColorStop(0.52, `rgba(164,208,255,${Math.min(1, a * 0.78 * shimmer)})`);
        gTop.addColorStop(0.82, `rgba(68,118,200,${Math.min(1, a * 0.32 * shimmer)})`);
        gTop.addColorStop(1.0, 'rgba(68,118,200,0)');
        ctx.strokeStyle = gTop;
        ctx.lineWidth = lw * rScale;
        ctx.lineCap = 'butt';
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, -R * 0.035, R * 1.12, R * 1.1, 0, Math.PI * 1.03, Math.PI * 1.97);
        ctx.stroke();

        const gBot = ctx.createLinearGradient(-R * 1.4, R, R * 1.4, R);
        gBot.addColorStop(0.0, 'rgba(68,118,200,0)');
        gBot.addColorStop(0.3, `rgba(202,228,255,${Math.min(1, a * 0.64 * shimmer)})`);
        gBot.addColorStop(0.68, `rgba(88,140,218,${Math.min(1, a * 0.3 * shimmer)})`);
        gBot.addColorStop(1.0, 'rgba(68,118,200,0)');
        ctx.strokeStyle = gBot;
        ctx.lineWidth = lw * 0.68 * rScale;
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, R * 0.045, R * 1.1, R * 1.02, 0, Math.PI * 0.06, Math.PI * 0.94);
        ctx.stroke();
      }

      // Back half of accretion disk (3 soft passes + Kepler arcs + infall particles)
      const backPasses: ReadonlyArray<[number, number]> = [
        [28, 0.14],
        [14, 0.24],
        [5.5, 0.34],
      ];
      for (const [lw, a] of backPasses) {
        const backGrad = ctx.createLinearGradient(-R * 3.5, 0, R * 3.5, 0);
        backGrad.addColorStop(0.0, 'rgba(58,108,188,0)');
        backGrad.addColorStop(0.24, `rgba(228,242,255,${Math.min(1, a * 1.25)})`);
        backGrad.addColorStop(0.5, `rgba(142,190,248,${Math.min(1, a * 0.85)})`);
        backGrad.addColorStop(0.78, `rgba(64,114,194,${Math.min(1, a * 0.42)})`);
        backGrad.addColorStop(1.0, 'rgba(58,108,188,0)');
        ctx.strokeStyle = backGrad;
        ctx.lineWidth = lw * rScale;
        ctx.lineCap = 'butt';
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, 0, R * 2.18, R * 2.18 * flatY, 0, Math.PI, Math.PI * 2);
        ctx.stroke();
      }

      for (const arc of a5DiskArcs) {
        const midA = (arc.angle + arc.arcLen * 0.5) % (Math.PI * 2);
        if (Math.sin(midA) >= 0) continue;
        const rx = R * arc.radiusNorm;
        const ry = rx * flatY;
        const doppler = 0.5 + 0.78 * Math.max(0, -Math.cos(midA));
        ctx.strokeStyle = a5PlasmaColor(arc.band, doppler, Math.min(0.88, arc.alpha * 0.6 * doppler));
        ctx.lineWidth = arc.width * rScale;
        ctx.lineCap = 'round';
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, arc.yOffset * R, rx, ry, 0, arc.angle, arc.angle + arc.arcLen);
        ctx.stroke();
      }

      for (const pt of a5InfallParticles) {
        if (Math.sin(pt.angle) >= 0) continue;
        const px = Math.cos(pt.angle) * R * pt.radiusNorm;
        const py = Math.sin(pt.angle) * R * pt.radiusNorm * flatY * 1.35;
        const flare = Math.min(1, Math.max(0, 1.8 - pt.radiusNorm));
        ctx.fillStyle = `rgba(228, 242, 255, ${0.32 + flare * 0.52})`;
        ctx.beginPath();
        ctx.arc(px, py, pt.size * (0.85 + flare * 0.4), 0, Math.PI * 2);
        ctx.fill();
      }

      // Layer 4: Opaque pure-black Event Horizon core (hides background stars 100%)
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      const voidGrad = ctx.createRadialGradient(0, 0, R * 0.65, 0, 0, R * 1.01);
      voidGrad.addColorStop(0, '#010205');
      voidGrad.addColorStop(0.92, '#010206');
      voidGrad.addColorStop(1, '#040812');
      ctx.fillStyle = voidGrad;
      ctx.beginPath();
      ctx.arc(0, 0, R, 0, Math.PI * 2);
      ctx.fill();

      // Layer 5: Dual Photon Ring + Monotonic Progress Arc (3 soft passes, 0 ctx.filter)
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = `rgba(176, 214, 255, ${Math.min(1, 0.14 + 0.08 * Math.sin(t * 2.4) + a5IgnitionFlash * 0.35)})`;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.arc(0, 0, R * 1.048, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = `rgba(228, 240, 255, ${Math.min(1, 0.36 + a5IgnitionFlash * 0.5)})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(0, 0, R * 1.005, 0, Math.PI * 2);
      ctx.stroke();

      if (p > 0.005) {
        const startA = -Math.PI / 2;
        const endA = startA + Math.PI * 2 * p;
        const progPasses: ReadonlyArray<[number, string]> = [
          [8.5, `rgba(164, 206, 255, ${Math.min(1, 0.26 + a5IgnitionFlash * 0.35)})`],
          [3.8, `rgba(208, 232, 255, ${Math.min(1, 0.52 + a5IgnitionFlash * 0.4)})`],
          [1.8, '#f8fbff'],
        ];
        ctx.lineCap = 'round';
        for (const [lw, color] of progPasses) {
          ctx.strokeStyle = color;
          ctx.lineWidth = lw;
          ctx.beginPath();
          ctx.arc(0, 0, R * 1.005, startA, endA);
          ctx.stroke();
        }
      }

      // Layer 6: Front Plasma Bridge + Front Infall Dust + Anamorphic Optical Flare
      const frontPasses: ReadonlyArray<{ w: number; a: number; rad: number }> = [
        { w: 28, a: 0.16, rad: 2.16 },
        { w: 16, a: 0.28, rad: 2.1 },
        { w: 8.5, a: 0.44, rad: 2.0 },
        { w: 3.4, a: 0.76, rad: 1.92 },
      ];
      for (const fp of frontPasses) {
        const gFront = ctx.createLinearGradient(-R * 3.6, 0, R * 3.6, 0);
        gFront.addColorStop(0.0, 'rgba(62,114,196,0)');
        gFront.addColorStop(0.22, `rgba(246,251,255,${Math.min(1, fp.a * (1.18 + p * 0.18))})`);
        gFront.addColorStop(0.46, `rgba(182,218,255,${Math.min(1, fp.a * (0.94 + p * 0.14))})`);
        gFront.addColorStop(0.76, `rgba(74,128,210,${Math.min(1, fp.a * 0.46)})`);
        gFront.addColorStop(1.0, 'rgba(62,114,196,0)');
        ctx.strokeStyle = gFront;
        ctx.lineWidth = fp.w * rScale;
        ctx.lineCap = 'butt';
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, 0, R * fp.rad, R * fp.rad * flatY, 0, 0.03, Math.PI - 0.03);
        ctx.stroke();
      }

      for (const arc of a5DiskArcs) {
        const midA = (arc.angle + arc.arcLen * 0.5) % (Math.PI * 2);
        if (Math.sin(midA) < 0) continue;
        const rx = R * arc.radiusNorm;
        const ry = rx * flatY;
        const doppler = 0.48 + 0.85 * Math.max(0, -Math.cos(midA));
        ctx.strokeStyle = a5PlasmaColor(arc.band, doppler, Math.min(0.96, arc.alpha * doppler));
        ctx.lineWidth = arc.width * rScale;
        ctx.lineCap = 'round';
        ctx.beginPath();
        drawSafeEllipse(ctx, 0, arc.yOffset * R, rx, ry, 0, arc.angle, arc.angle + arc.arcLen);
        ctx.stroke();
      }

      for (const pt of a5InfallParticles) {
        if (Math.sin(pt.angle) < 0) continue;
        const px = Math.cos(pt.angle) * R * pt.radiusNorm;
        const py = Math.sin(pt.angle) * R * pt.radiusNorm * flatY * 1.35;
        const flare = Math.min(1, Math.max(0, 1.9 - pt.radiusNorm));
        const dopplerBoost = 0.65 + 0.55 * Math.max(0, -Math.cos(pt.angle));
        ctx.fillStyle = `rgba(244, 250, 255, ${Math.min(1, (0.42 + flare * 0.58) * dopplerBoost)})`;
        ctx.beginPath();
        ctx.arc(px, py, pt.size * (0.95 + flare * 0.55), 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft horizontal optical flare aligned strictly along the FRONT plasma bridge
      // (never cuts across y = 0 inside the black hole void)
      const flareY = R * 1.92 * flatY * 0.88;
      ctx.save();
      ctx.translate(0, flareY);
      ctx.scale(1, 0.08);
      const flareGrad = ctx.createRadialGradient(-R * 0.45, 0, R * 0.15, 0, 0, R * 4.2);
      flareGrad.addColorStop(0.0, `rgba(240, 248, 255, ${Math.min(1, 0.24 + a5IgnitionFlash * 0.25)})`);
      flareGrad.addColorStop(0.36, `rgba(164, 208, 255, ${Math.min(1, 0.11 + a5IgnitionFlash * 0.12)})`);
      flareGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = flareGrad;
      ctx.beginPath();
      ctx.arc(0, 0, R * 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.restore();

      // Layer 7: Portal Dive Reveal (Gravitational Shockwave + destination-out cutout)
      if (a5RevealActive) {
        // Gravitational shockwave (0ms -> 560ms)
        if (a5RevealElapsedMs <= 560) {
          const shockRaw = Math.min(1, a5RevealElapsedMs / 560);
          const easeOutExpo = shockRaw >= 1 ? 1 : 1 - Math.pow(2, -10 * shockRaw);
          const shockR = R * (1.02 + easeOutExpo * 5.6);
          const shockAlpha = (1 - shockRaw) * 0.75;
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.strokeStyle = `rgba(220, 238, 255, ${shockAlpha})`;
          ctx.lineWidth = 2.4 * (1 - shockRaw * 0.6);
          ctx.beginPath();
          ctx.arc(cx, cy, shockR, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = `rgba(148, 198, 255, ${shockAlpha * 0.38})`;
          ctx.lineWidth = 10 * (1 - shockRaw * 0.5);
          ctx.beginPath();
          ctx.arc(cx, cy, shockR, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }

        // Radial portal cutout (150ms -> A5_PORTAL_REVEAL_MS)
        const openDelay = Math.max(
          0,
          Math.min(1, (a5RevealElapsedMs - 150) / (A5_PORTAL_REVEAL_MS - 150)),
        );
        if (openDelay > 0) {
          const holeR = R * 0.25 + Math.pow(openDelay, 2.05) * Math.hypot(width, height) * 0.96;

          ctx.save();
          ctx.globalCompositeOperation = 'destination-out';
          const maskGrad = ctx.createRadialGradient(
            cx,
            cy,
            Math.max(1, holeR * 0.72),
            cx,
            cy,
            holeR,
          );
          maskGrad.addColorStop(0, 'rgba(0, 0, 0, 1)');
          maskGrad.addColorStop(0.84, 'rgba(0, 0, 0, 0.96)');
          maskGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
          ctx.fillStyle = maskGrad;
          ctx.beginPath();
          ctx.arc(cx, cy, holeR, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();

          // Silver lip sliding outward along the portal edge
          const lipAlpha = Math.sin(openDelay * Math.PI) * 0.62;
          if (lipAlpha > 0.01) {
            ctx.save();
            ctx.globalCompositeOperation = 'lighter';
            ctx.strokeStyle = `rgba(220, 238, 255, ${lipAlpha})`;
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.arc(cx, cy, holeR * 0.92, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      // Defensive reset (also covers jsdom stubs where save/restore are no-ops)
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
    }

    rafId = window.requestAnimationFrame(frame);
  };

  rafId = window.requestAnimationFrame(frame);

  return {
    setTargetProgress: (p: number) => {
      targetProgress = Math.max(0, Math.min(1, p));
    },
    triggerReveal: () => {
      targetProgress = 1;
      if (variant === 'a5' && !a5RevealActive) {
        a5RevealActive = true;
        a5RevealElapsedMs = 0;
        a5IgnitionFlash = 1;
      }
    },
    destroy: () => {
      destroyed = true;
      if (a5GlowCanvas) {
        a5GlowCanvas.width = 0;
        a5GlowCanvas.height = 0;
        a5GlowCanvas = null;
      }
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener('resize', resize);
      window.removeEventListener('mousemove', handleMouseMove);
    },
  };
}
