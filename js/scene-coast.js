// Animated first-person "coastal boardwalk at dusk" scene for the walk screen.
// Plain canvas 2D, no images, no network, no libraries. Everything that moves is a
// function of the distance walked, so at belt speed 0 the picture is perfectly still.
//
//   const scene = createTrailScene(canvas);
//   scene.setSpeed(4.5);   // belt km/h, 0..12, eased like a real belt
//   scene.start();         // stop(), destroy()

const MAX_KMH = 12;
const FRAME_MS = 1000 / 30;     // 30 fps cap
const VISUAL_GAIN = 1.2;        // world metres per real metre walked (reads livelier)
const SPRING_W = 6;             // critically damped spring; settles in about 1 s

// World layout, metres. Camera is at x = 0, looking down +z.
const CAM_H = 1.6;
const DECK_HALF = 1.2;          // boardwalk half-width
const BEAM_W = 0.14;            // dark edge beam
const PLANK = 0.6;              // plank pitch along z
const GAP = 0.09;               // dark gap between planks
const SHORE_X0 = -(1.2 + 0.14 + 0.25); // water laps the deck just past the edge beam
const SHORE_SLOPE = 0;
const SLOT = 0.5;               // sprite slot pitch
const Z_NEAR = 0.7;
const Z_FAR = 260;
const PLANK_DETAIL_Z = 26;

const C = {
  skyTop: '#241d47', skyMid: '#5a3a73', skyLow: '#b65a78', skyHorizon: '#f29a62', skyGlow: '#ffc583',
  seaFar: '#9a6f93', seaMid: '#4a4877', seaNear: '#232a4f',
  sandFar: '#c48c80', sandMid: '#9a6d6c', sandNear: '#5a4150',
  farDunes: '#a8687d',
  dune: '#8a5d66', duneCrest: '#d09a86',
  deck: '#83573c', deckGap: '#3a241f', beam: '#4a2d25',
  planks: ['#8f5f40', '#7c5036', '#966846', '#85593b'],
  post: '#3a2521', rope: '#2a1b1a',
  lampPole: '#26212f', lampGlass: '#ffe6ad',
  grassA: '#55603d', grassB: '#68703f',
  wave: 'rgba(255, 208, 186, 0.22)', foam: 'rgba(255, 226, 210, 0.45)',
  glitter: '#ffc27c', cloud: 'rgba(255, 176, 150, 0.32)', sun: '#ffe2a2',
};

function hash(n, salt) {
  let x = Math.imul(n | 0, 374761393) ^ Math.imul(salt | 0, 668265263);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

function makeGlowSprite(size, stops) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const r = size / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  for (let i = 0; i < stops.length; i++) grad.addColorStop(stops[i][0], stops[i][1]);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return c;
}

export function createTrailScene(canvas) {
  const ctx = canvas.getContext('2d');

  // Motion state.
  let target = 0;      // km/h requested
  let speed = 0;       // km/h shown (eased)
  let accel = 0;       // km/h per second (spring velocity)
  let pos = 0;         // world metres walked

  // Loop state.
  let running = false;
  let destroyed = false;
  let rafId = 0;
  let lastTime = -1;
  let dirty = true;    // needs a redraw even when still
  let sizeDirty = true;

  // Layout (CSS pixels), recomputed on resize.
  let W = 0, H = 0, dpr = 1, hy = 0, f = 1, cx = 0, sunX = 0, sunR = 0;
  let skyGrad = null, seaGrad = null, sandGrad = null, hazeGrad = null, vignette = null;
  let farDunes = null;

  const lampGlow = makeGlowSprite(64, [[0, 'rgba(255,236,190,0.95)'], [0.25, 'rgba(255,200,130,0.45)'], [1, 'rgba(255,170,100,0)']]);
  const sunGlow = makeGlowSprite(256, [[0, 'rgba(255,236,190,0.9)'], [0.18, 'rgba(255,200,130,0.55)'], [0.5, 'rgba(255,150,110,0.18)'], [1, 'rgba(255,130,110,0)']]);

  function layout() {
    const cw = canvas.clientWidth | 0;
    const ch = canvas.clientHeight | 0;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    sizeDirty = false;
    if (cw === W && ch === H && ratio === dpr && skyGrad) return;
    W = cw; H = ch; dpr = ratio;
    const bw = Math.max(1, Math.round(W * dpr));
    const bh = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;

    const portrait = H > W;
    hy = Math.round(H * (portrait ? 0.46 : 0.5));
    f = Math.min(W, H) * 1.0;
    cx = W / 2;
    // Sun sits over the sea, left of where the bay meets the horizon.
    const seaEdge = cx + SHORE_SLOPE * f;
    sunX = seaEdge - Math.max(Math.min(W, H) * 0.3, W * 0.22);
    sunR = Math.min(W, H) * 0.06;

    skyGrad = ctx.createLinearGradient(0, 0, 0, hy);
    skyGrad.addColorStop(0, C.skyTop);
    skyGrad.addColorStop(0.42, C.skyMid);
    skyGrad.addColorStop(0.75, C.skyLow);
    skyGrad.addColorStop(0.94, C.skyHorizon);
    skyGrad.addColorStop(1, C.skyGlow);

    seaGrad = ctx.createLinearGradient(0, hy, 0, H);
    seaGrad.addColorStop(0, C.seaFar);
    seaGrad.addColorStop(0.12, C.seaMid);
    seaGrad.addColorStop(1, C.seaNear);

    sandGrad = ctx.createLinearGradient(0, hy, 0, H);
    sandGrad.addColorStop(0, C.sandFar);
    sandGrad.addColorStop(0.25, C.sandMid);
    sandGrad.addColorStop(1, C.sandNear);

    const hazeH = (H - hy) * 0.16;
    hazeGrad = ctx.createLinearGradient(0, hy - 2, 0, hy + hazeH);
    hazeGrad.addColorStop(0, 'rgba(244,160,120,0.85)');
    hazeGrad.addColorStop(1, 'rgba(244,160,120,0)');

    vignette = ctx.createRadialGradient(cx, H * 0.55, Math.min(W, H) * 0.35, cx, H * 0.55, Math.max(W, H) * 0.8);
    vignette.addColorStop(0, 'rgba(8,10,20,0)');
    vignette.addColorStop(1, 'rgba(8,10,20,0.45)');

    // Distant dune ridge on the right horizon (effectively at infinity: static).
    farDunes = new Path2D();
    const x0 = seaEdge + 10;
    const amp = Math.min(W, H) * 0.035;
    farDunes.moveTo(x0, hy + 1);
    let x = x0;
    let i = 0;
    while (x < W + 40) {
      const w = (0.12 + hash(i, 91) * 0.16) * Math.min(W, H);
      const h = amp * (0.35 + hash(i, 92) * 0.65);
      farDunes.quadraticCurveTo(x + w * 0.45, hy - h * 1.9, x + w, hy - h * 0.15);
      x += w; i++;
    }
    farDunes.lineTo(W + 40, hy + 1);
    farDunes.closePath();
    dirty = true;
  }

  // ---- projection helpers (no allocation) ----
  let camH = CAM_H;
  function sy(z) { return hy + camH * f / z; }
  function sx(x, z) { return cx + x * f / z; }
  function shoreX(z) { return SHORE_X0 + SHORE_SLOPE * z; }

  function quadDeck(x0, x1, z0, z1) {
    // ground quad between lateral x0..x1 and depths z0 (near) .. z1 (far)
    const s0 = f / z0, s1 = f / z1;
    const y0 = hy + camH * s0, y1 = hy + camH * s1;
    ctx.moveTo(cx + x0 * s0, y0);
    ctx.lineTo(cx + x1 * s0, y0);
    ctx.lineTo(cx + x1 * s1, y1);
    ctx.lineTo(cx + x0 * s1, y1);
    ctx.closePath();
  }

  function fadeFor(z, start, end) { return 1 - clamp01((z - start) / (end - start)); }

  // ---- drawing ----
  function drawSky() {
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, W, hy + 1);

    // Long thin clouds drifting slowly with distance walked (parallax-ish).
    ctx.fillStyle = C.cloud;
    const span = W + 400;
    for (let i = 0; i < 6; i++) {
      const base = hash(i, 11) * span;
      const drift = pos * (0.6 + hash(i, 12) * 0.8);
      let x = (base + drift) % span;
      if (x < 0) x += span;
      x -= 200;
      const y = hy * (0.18 + hash(i, 13) * 0.55);
      const w = Math.min(W, H) * (0.25 + hash(i, 14) * 0.35);
      const h = Math.max(3, w * 0.035);
      ctx.beginPath();
      ctx.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Low sun, half sunk into the sea.
    const gs = sunR * 9;
    ctx.drawImage(sunGlow, sunX - gs / 2, hy - gs / 2, gs, gs);
    ctx.fillStyle = C.sun;
    ctx.beginPath();
    ctx.arc(sunX, hy + sunR * 0.25, sunR, Math.PI, 0);
    ctx.fill();

    ctx.fillStyle = C.farDunes;
    ctx.fill(farDunes);
  }

  function drawGround() {
    ctx.fillStyle = sandGrad;
    ctx.fillRect(0, hy, W, H - hy);

    // Sea: everything left of the curving shoreline.
    ctx.fillStyle = seaGrad;
    ctx.beginPath();
    ctx.moveTo(-2, hy);
    let first = true;
    for (let i = 0; i <= 24; i++) {
      // sample far -> near, denser near the viewer
      const t = i / 24;
      const z = Z_FAR * Math.pow(Z_NEAR / Z_FAR, t);
      const x = sx(shoreX(z), z);
      const y = sy(z);
      if (first) { ctx.lineTo(x, hy); first = false; }
      ctx.lineTo(x, y);
      if (x < -2 || y > H + 2) break;
    }
    ctx.lineTo(-2, H + 2);
    ctx.closePath();
    ctx.fill();

    // Waves: soft light streaks rolling towards the viewer with the walk.
    ctx.strokeStyle = C.wave;
    const WAVE = 2.6;
    const kStart = Math.ceil((pos + 1.2) / WAVE);
    const kEnd = Math.floor((pos + 90) / WAVE);
    for (let k = kEnd; k >= kStart; k--) {
      const z = k * WAVE - pos;
      const y = sy(z);
      if (y > H + 4) continue;
      const edge = sx(shoreX(z), z) - 3;
      if (edge <= 0) continue;
      const s = f / z;
      ctx.globalAlpha = fadeFor(z, 30, 90);
      ctx.lineWidth = Math.min(4, Math.max(1, 0.05 * s));
      ctx.beginPath();
      // two or three dashes per row, positions seeded by the world row
      const segs = 2 + ((hash(k, 21) * 2) | 0);
      for (let j = 0; j < segs; j++) {
        const a = hash(k, 30 + j) * edge;
        const len = (0.8 + hash(k, 40 + j) * 2.2) * s;
        const b = Math.min(edge, a + len);
        if (b > a + 1) { ctx.moveTo(a, y); ctx.lineTo(b, y); }
      }
      ctx.stroke();
    }

    // Sun glitter: a shimmering column on the water below the sun.
    ctx.fillStyle = C.glitter;
    const GL = 0.8;
    const gStart = Math.ceil((pos + 1.5) / GL);
    const gEnd = Math.floor((pos + 180) / GL);
    for (let k = gEnd; k >= gStart; k--) {
      const z = k * GL - pos;
      const y = sy(z);
      if (y > H) continue;
      const near = clamp01(1 - z / 60);
      const w = sunR * (0.35 + hash(k, 51) * 1.1) * (0.6 + near * 1.6);
      const x = sunX + (hash(k, 52) - 0.5) * sunR * (0.6 + near * 2.5);
      const edge = sx(shoreX(z), z) - 2;
      const right = Math.min(x + w / 2, edge);
      const left = x - w / 2;
      if (right <= left) continue;
      const h = Math.max(1, Math.min(3, 0.035 * f / z));
      ctx.globalAlpha = 0.25 + hash(k, 53) * 0.5;
      ctx.fillRect(left, y, right - left, h);
    }
    ctx.globalAlpha = 1;

    // Foam along the shoreline.
    ctx.strokeStyle = C.foam;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      const z = Z_FAR * Math.pow(Z_NEAR / Z_FAR, t);
      const x = sx(shoreX(z), z);
      const y = sy(z);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      if (x < -2 || y > H + 2) break;
    }
    ctx.stroke();
  }

  function drawDeck() {
    const hw = DECK_HALF;
    // Far part: solid average wood colour.
    ctx.fillStyle = C.deck;
    ctx.beginPath();
    quadDeck(-hw, hw, PLANK_DETAIL_Z - 2, Z_FAR);
    ctx.fill();
    // Near part: gap colour shows between planks.
    ctx.fillStyle = C.deckGap;
    ctx.beginPath();
    quadDeck(-hw, hw, Z_NEAR, PLANK_DETAIL_Z);
    ctx.fill();

    // Planks streaming towards the viewer, far to near.
    const kStart = Math.floor((pos + Z_NEAR) / PLANK);
    const kEnd = Math.ceil((pos + PLANK_DETAIL_Z) / PLANK);
    for (let k = kEnd; k >= kStart; k--) {
      const zFarEdge = (k + 1) * PLANK - pos;          // far edge of this plank
      const zNearEdge = k * PLANK + GAP - pos;          // near edge after the gap
      const z0 = Math.max(zNearEdge, Z_NEAR);
      const z1 = zFarEdge;
      if (z1 <= z0) continue;
      // Gap fades out as it becomes thinner than a pixel; then planks merge into deck colour.
      const gapPx = camH * f * GAP / (zNearEdge * zNearEdge);
      const gapA = clamp01(gapPx / 1.2);
      ctx.fillStyle = C.planks[(hash(k, 61) * 4) | 0];
      ctx.globalAlpha = 1;
      ctx.beginPath();
      if (gapA < 1) {
        // blend the gap away: draw the plank over the whole pitch, then the gap on top
        quadDeck(-hw, hw, Math.max(k * PLANK - pos, Z_NEAR), z1);
        ctx.fill();
        if (gapA > 0.02 && zNearEdge > Z_NEAR) {
          ctx.fillStyle = C.deckGap;
          ctx.globalAlpha = gapA;
          ctx.beginPath();
          quadDeck(-hw, hw, k * PLANK - pos, zNearEdge);
          ctx.fill();
        }
      } else {
        quadDeck(-hw, hw, z0, z1);
        ctx.fill();
      }
      // Fade the per-plank tone into the flat far colour.
      const far = clamp01((zFarEdge - (PLANK_DETAIL_Z - 8)) / 8);
      if (far > 0) {
        ctx.fillStyle = C.deck;
        ctx.globalAlpha = far;
        ctx.beginPath();
        quadDeck(-hw, hw, Math.max(k * PLANK - pos, Z_NEAR), z1);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    // Dark edge beams.
    ctx.fillStyle = C.beam;
    ctx.beginPath();
    quadDeck(-hw - BEAM_W, -hw, Z_NEAR, Z_FAR);
    quadDeck(hw, hw + BEAM_W, Z_NEAR, Z_FAR);
    ctx.fill();

    // Horizon haze over the ground.
    ctx.fillStyle = hazeGrad;
    ctx.fillRect(0, hy - 2, W, (H - hy) * 0.16 + 2);
  }

  function drawDune(k, z) {
    const x = 9 + hash(k, 4) * 30;
    const w = 6 + hash(k, 5) * 12;
    const h = 1.0 + hash(k, 6) * 2.6;
    const s = f / z;
    const yb = sy(z);
    const xl = cx + (x - w / 2) * s;
    const xr = cx + (x + w / 2) * s;
    if (xl > W || xr < 0) return;
    const top = yb - h * s;
    ctx.globalAlpha = fadeFor(z, 140, Z_FAR);
    ctx.fillStyle = C.dune;
    ctx.beginPath();
    ctx.moveTo(xl, yb);
    ctx.quadraticCurveTo(xl + (xr - xl) * 0.38, top - (yb - top) * 0.9, xr, yb);
    ctx.closePath();
    ctx.fill();
    // lit crest on the sun side: the first part of the same curve (de Casteljau split)
    const p1x = xl + (xr - xl) * 0.38, p1y = top - (yb - top) * 0.9;
    const t = 0.5;
    const q1x = xl + (p1x - xl) * t, q1y = yb + (p1y - yb) * t;
    const mx = (1 - t) * (1 - t) * xl + 2 * (1 - t) * t * p1x + t * t * xr;
    const my = (1 - t) * (1 - t) * yb + 2 * (1 - t) * t * p1y + t * t * yb;
    ctx.strokeStyle = C.duneCrest;
    ctx.lineWidth = Math.max(1, Math.min(4, 0.08 * s));
    ctx.beginPath();
    ctx.moveTo(xl, yb);
    ctx.quadraticCurveTo(q1x, q1y, mx, my);
    ctx.stroke();
  }

  function drawTuft(k, z, side) {
    const r = hash(k, 7);
    const x = side > 0 ? DECK_HALF + 0.45 + r * r * 7 : -(DECK_HALF + 0.3 + r * 0.5);
    if (side < 0 && x < shoreX(z) + 0.2) return;
    const s = f / z;
    const h = (0.35 + hash(k, 8) * 0.45) * s;
    const w = h * 0.9;
    const bx = cx + x * s;
    if (bx + w < 0 || bx - w > W) return;
    const by = sy(z);
    ctx.globalAlpha = fadeFor(z, 30, 55);
    ctx.fillStyle = hash(k, 9) < 0.5 ? C.grassA : C.grassB;
    ctx.beginPath();
    for (let b = 0; b < 5; b++) {
      const lean = (b - 2) * 0.32 + (hash(k, 100 + b) - 0.5) * 0.3;
      const bh = h * (0.65 + hash(k, 110 + b) * 0.35);
      const x0 = bx + (b - 2) * w * 0.12;
      ctx.moveTo(x0 - w * 0.07, by);
      ctx.lineTo(x0 + lean * w, by - bh);
      ctx.lineTo(x0 + w * 0.07, by);
    }
    ctx.fill();
  }

  function drawPost(k, z, side) {
    const x = side * (DECK_HALF + BEAM_W * 0.5);
    const s = f / z;
    const yb = sy(z);
    const ph = 0.95 * s;
    const pw = Math.max(1.5, 0.13 * s);
    const px = cx + x * s;
    ctx.globalAlpha = fadeFor(z, 70, 120);
    ctx.fillStyle = C.post;
    ctx.fillRect(px - pw / 2, yb - ph, pw, ph);
    // rope to the previous (farther) post, with a little sag
    const z2 = z + 6 * SLOT;
    const s2 = f / z2;
    const px2 = cx + x * s2;
    const py2 = sy(z2) - 0.9 * s2;
    const py = yb - 0.9 * s;
    ctx.strokeStyle = C.rope;
    ctx.lineWidth = Math.max(1, Math.min(5, 0.035 * s));
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.quadraticCurveTo((px + px2) / 2, (py + py2) / 2 + 0.22 * (s + s2) / 2, px2, py2);
    ctx.stroke();
  }

  function drawLamp(k, z) {
    const x = DECK_HALF + BEAM_W + 0.15;
    const s = f / z;
    const yb = sy(z);
    const px = cx + x * s;
    const top = yb - 3.3 * s;
    const fade = fadeFor(z, 110, 180);
    // warm pool of light on the deck
    // (a ground circle of radius R under the lantern, faded out as it reaches the viewer)
    const near = clamp01((z - 2.5) / 4);
    if (near > 0) {
      const R = 1.1;
      const yTop = sy(z + R);
      const yBot = sy(Math.max(z - R, Z_NEAR));
      ctx.globalAlpha = 0.2 * fade * near;
      ctx.fillStyle = C.glitter;
      ctx.beginPath();
      ctx.ellipse(cx + 0.75 * s, (yTop + yBot) / 2, R * s, Math.max(0.5, (yBot - yTop) / 2), 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = fade;
    ctx.fillStyle = C.lampPole;
    const pw = Math.max(1.5, 0.11 * s);
    ctx.fillRect(px - pw / 2, top, pw, yb - top);
    // arm over the deck and lantern
    const ax = cx + (x - 0.45) * s;
    ctx.fillRect(ax, top - pw * 0.2, px - ax, Math.max(1, pw * 0.6));
    const lw = Math.max(2, 0.22 * s);
    ctx.fillRect(ax - lw / 2, top, lw, lw * 0.35);
    ctx.fillStyle = C.lampGlass;
    ctx.fillRect(ax - lw * 0.35, top + lw * 0.35, lw * 0.7, lw * 0.7);
    // halo: capped in size and faded as the lamp passes overhead, so it never washes the screen
    const halo = clamp01((z - 2) / 4);
    if (halo > 0) {
      const gs = Math.min(2.4 * s, Math.min(W, H) * 0.45);
      ctx.globalAlpha = fade * halo;
      ctx.drawImage(lampGlow, ax - gs / 2, top + lw * 0.7 - gs / 2, gs, gs);
    }
  }

  function drawSprites() {
    const kFar = Math.floor((pos + Z_FAR) / SLOT);
    const kNear = Math.ceil((pos + Z_NEAR + 0.2) / SLOT);
    for (let k = kFar; k >= kNear; k--) {
      const z = k * SLOT - pos;
      if (hash(k, 3) < 0.05) drawDune(k, z);
      if (z < 55) {
        if (hash(k, 10) < 0.55) drawTuft(k, z, 1);
        if (hash(k, 12) < 0.12) drawTuft(k, z, -1);
      }
      if (z < 120 && k % 6 === 0) { drawPost(k, z, -1); drawPost(k, z, 1); }
      if (z < 180 && k % 28 === 14) drawLamp(k, z);
    }
    ctx.globalAlpha = 1;
  }

  function render() {
    // Gentle head bob tied to steps (distance), so it freezes with the belt.
    const bobAmp = 0.014 * clamp01(speed / 3);
    camH = CAM_H + bobAmp * Math.sin(pos * Math.PI * 2 / 0.75);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawSky();
    drawGround();
    drawDeck();
    drawSprites();
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, W, H);
  }

  function step(dt) {
    // Critically damped spring: ease in and out, no jumps, no overshoot to speak of.
    const a = SPRING_W * SPRING_W * (target - speed) - 2 * SPRING_W * accel;
    accel += a * dt;
    speed += accel * dt;
    if (speed < 0) { speed = 0; accel = 0; }
    if (Math.abs(target - speed) < 0.002 && Math.abs(accel) < 0.01) { speed = target; accel = 0; }
    pos += (speed / 3.6) * VISUAL_GAIN * dt;
  }

  function isIdle() { return speed === target && accel === 0 && speed === 0; }

  function frame(now) {
    rafId = 0;
    if (!running || destroyed || document.hidden) return;
    if (lastTime < 0) lastTime = now - FRAME_MS;
    const elapsed = now - lastTime;
    if (elapsed >= FRAME_MS - 4) {
      lastTime = now;
      const dt = Math.min(elapsed, 100) / 1000;
      if (sizeDirty) layout();
      const wasIdle = isIdle();
      step(dt);
      if (!wasIdle || dirty) {
        if (W > 0 && H > 0) render();
        dirty = false;
      }
      if (isIdle() && !dirty && !sizeDirty) return; // nothing moves: sleep until woken
    }
    rafId = requestAnimationFrame(frame);
  }

  function wake() {
    if (running && !destroyed && !rafId && !document.hidden) {
      lastTime = -1;
      rafId = requestAnimationFrame(frame);
    }
  }

  function onVisibility() {
    if (document.hidden) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    } else {
      wake();
    }
  }

  function onResize() { sizeDirty = true; dirty = true; wake(); }

  let ro = null;
  let listening = false;
  function listen(on) {
    if (on === listening) return;
    listening = on;
    if (on) {
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('resize', onResize);
      if (typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(onResize);
        ro.observe(canvas);
      }
    } else {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', onResize);
      if (ro) { ro.disconnect(); ro = null; }
    }
  }

  function stop() {
    running = false;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  return {
    setSpeed(kmh) {
      const v = Number(kmh);
      target = Number.isFinite(v) ? Math.min(MAX_KMH, Math.max(0, v)) : 0;
      wake();
    },
    start() {
      if (destroyed || running) return;
      running = true;
      dirty = true;
      sizeDirty = true;
      listen(true);
      wake();
    },
    stop,
    destroy() {
      stop();
      destroyed = true;
      listen(false);
    },
  };
}
