"use client";

import { useEffect, useRef } from "react";

/**
 * Holiday snowfall (December 1 to January 6, on the visitor's own calendar): small ice crystals drift down the page.
 * Click one and it shatters. Decoration only: the canvas never takes clicks (a click on a button under a flake still
 * presses the button), it is off for anyone who prefers reduced motion, and it pauses when the tab is hidden.
 */

const isHoliday = (d: Date) => (d.getMonth() === 11 && d.getDate() >= 1) || (d.getMonth() === 0 && d.getDate() <= 6);

type Flake = { x: number; y: number; r: number; depth: number; vy: number; sway: number; phase: number; rot: number; spin: number; crystal: boolean };
type Shard = { x: number; y: number; vx: number; vy: number; rot: number; spin: number; len: number };
type Pop = { x: number; y: number; r: number; t: number; shards: Shard[] };

const POP_MS = 520;

export function HolidaySnow() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!isHoliday(new Date())) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    let w = 0;
    let h = 0;
    let dpr = 1;
    let flakes: Flake[] = [];
    const pops: Pop[] = [];
    let color = "#8fb1ff";
    let frame = 0;
    let last = performance.now();

    const readColor = () => {
      // The brand tint of the current theme: pale blue on dark, deeper blue on light.
      const v = getComputedStyle(document.documentElement).getPropertyValue("--brand-ink").trim();
      if (v) color = v;
    };

    const spawn = (anywhere: boolean): Flake => {
      // Three depths: far powder (small, slow, faint), then two layers of crystals.
      const depth = Math.random() < 0.4 ? 0 : Math.random() < 0.6 ? 1 : 2;
      const r = depth === 0 ? 1.2 + Math.random() * 1.2 : depth === 1 ? 4 + Math.random() * 3 : 7 + Math.random() * 4;
      return {
        x: Math.random() * w,
        y: anywhere ? Math.random() * h : -20 - Math.random() * 80,
        r,
        depth,
        vy: depth === 0 ? 14 + Math.random() * 10 : depth === 1 ? 24 + Math.random() * 14 : 34 + Math.random() * 18,
        sway: 6 + Math.random() * 14,
        phase: Math.random() * Math.PI * 2,
        rot: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.6,
        crystal: depth > 0,
      };
    };

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Light enough to read through: about one flake per 26,000 square pixels, at most 48.
      const want = Math.min(48, Math.max(14, Math.round((w * h) / 26_000)));
      while (flakes.length < want) flakes.push(spawn(true));
      flakes = flakes.slice(0, want);
    };

    const drawCrystal = (f: Flake, alpha: number) => {
      ctx.save();
      ctx.translate(f.x, f.y);
      ctx.rotate(f.rot);
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = f.depth === 2 ? 1.4 : 1.1;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        const cx = Math.cos(a);
        const sy = Math.sin(a);
        ctx.moveTo(0, 0);
        ctx.lineTo(cx * f.r, sy * f.r);
        // Two small branches on each arm make it read as ice, not a star.
        const bx = cx * f.r * 0.55;
        const by = sy * f.r * 0.55;
        const b = f.r * 0.32;
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a + 0.75) * b, by + Math.sin(a + 0.75) * b);
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a - 0.75) * b, by + Math.sin(a - 0.75) * b);
      }
      ctx.stroke();
      ctx.restore();
    };

    const drawPop = (p: Pop, now: number) => {
      const k = Math.min(1, (now - p.t) / POP_MS);
      const fade = 1 - k;
      ctx.save();
      ctx.strokeStyle = color;
      // A soft ring that opens and fades.
      ctx.globalAlpha = 0.5 * fade;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * (1 + k * 2.6), 0, Math.PI * 2);
      ctx.stroke();
      // Shards fly out, slow down, fall a little.
      ctx.globalAlpha = 0.9 * fade;
      ctx.lineWidth = 1.3;
      ctx.lineCap = "round";
      for (const s of p.shards) {
        const t = (now - p.t) / 1000;
        const x = p.x + s.vx * t;
        const y = p.y + s.vy * t + 90 * t * t;
        const a = s.rot + s.spin * t;
        ctx.beginPath();
        ctx.moveTo(x - Math.cos(a) * s.len, y - Math.sin(a) * s.len);
        ctx.lineTo(x + Math.cos(a) * s.len, y + Math.sin(a) * s.len);
        ctx.stroke();
      }
      ctx.restore();
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, w, h);
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.vy * dt;
        f.phase += dt * 0.9;
        f.x += Math.sin(f.phase) * f.sway * dt;
        f.rot += f.spin * dt;
        if (f.y > h + 20 || f.x < -30 || f.x > w + 30) {
          flakes[i] = spawn(false);
          continue;
        }
        if (f.crystal) drawCrystal(f, f.depth === 2 ? 0.75 : 0.5);
        else {
          ctx.globalAlpha = 0.35;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
      for (let i = pops.length - 1; i >= 0; i--) {
        if (now - pops[i].t > POP_MS) pops.splice(i, 1);
        else drawPop(pops[i], now);
      }
      frame = requestAnimationFrame(tick);
    };

    // Clicks pass through to the page; we only look at where they landed.
    const onPointer = (e: PointerEvent) => {
      let hit = -1;
      let best = Infinity;
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        if (!f.crystal) continue;
        const d = Math.hypot(f.x - e.clientX, f.y - e.clientY);
        if (d < Math.max(14, f.r * 2) && d < best) {
          best = d;
          hit = i;
        }
      }
      if (hit < 0) return;
      const f = flakes[hit];
      const shards: Shard[] = Array.from({ length: 7 }, (_, i) => {
        const a = (i / 7) * Math.PI * 2 + Math.random() * 0.4;
        const sp = 60 + Math.random() * 70;
        return { x: f.x, y: f.y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 20, rot: a, spin: (Math.random() - 0.5) * 8, len: f.r * 0.28 + 1 };
      });
      pops.push({ x: f.x, y: f.y, r: f.r, t: performance.now(), shards });
      flakes[hit] = spawn(false);
    };

    const onVisibility = () => {
      cancelAnimationFrame(frame);
      if (!document.hidden) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };

    readColor();
    resize();
    const themeTimer = setInterval(readColor, 2_000);
    window.addEventListener("resize", resize);
    window.addEventListener("pointerdown", onPointer, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(themeTimer);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return <canvas ref={ref} aria-hidden className="pointer-events-none fixed inset-0 z-40" />;
}
