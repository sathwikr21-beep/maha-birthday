(() => {
  'use strict';

  const DATA = window.PORTRAIT_DATA;
  if (!DATA || !DATA.cells) {
    console.error('Portrait data missing.');
    return;
  }

  // Region identifiers matching portrait-data.js
  const R_HAIR  = 1;
  const R_FACE  = 2;
  const R_EYE_L = 3;
  const R_EYE_R = 4;
  const R_BINDI = 5;
  const R_HAND  = 6;
  const R_BODY  = 7;

  const COLS = DATA.cols;
  const ROWS = DATA.rows;
  const SRC_W = DATA.srcW;
  const SRC_H = DATA.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = DATA.ramp;
  const RAMP_LEN = RAMP.length;
  const FALL_GLYPHS = ['.', ':', ',', ';', '-', '~', '+', '*', '!', '?'];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15]; // smooth skin texture chars: ;-~=+*#%@0

  const FACE_CX = DATA.faceCenter[0] * SRC_W;
  const FACE_CY = DATA.faceCenter[1] * SRC_H;
  const EYE_MID_X = ((DATA.eyes.left.cx + DATA.eyes.right.cx) * 0.5) * SRC_W;
  const EYE_MID_Y = ((DATA.eyes.left.cy + DATA.eyes.right.cy) * 0.5) * SRC_H;

  // Timeline constants (seconds)
  const PHASE1_END = 5.0;     // 0–5s: top-to-bottom portrait materialization
  const REVEAL_END = 7.0;     // 5–7s: 2-second full portrait reveal hold
  const ZOOM_END   = 10.4;    // 7–10.4s: smooth cinematic zoom toward face
  const BDAY_START = 10.6;    // 10.6s: "Happy Birthday!" begins falling on left
  const BDAY_END   = 14.2;    // 14.2s: "Happy Birthday!" finishes materializing

  // Canvas setup
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  // Offscreen lightweight bloom canvas (1/4 resolution) for subtle color-matched highlight glow
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Full-color palette buckets: each portrait color x 6 dynamic brightness levels (zero per-frame GC)
  const SRC_PALETTE = Array.isArray(DATA.palette) && DATA.palette.length > 0
    ? DATA.palette
    : [[235, 238, 242]];
  const NUM_COLORS = SRC_PALETTE.length;
  const BRIGHT_LEVELS = 6;
  const TOTAL_BUCKETS = NUM_COLORS * BRIGHT_LEVELS;
  const PALETTE = new Array(TOTAL_BUCKETS);
  const GLOW_PALETTE = new Array(NUM_COLORS);
  let compactMode = false;

  function rebuildPalettes(isCompact) {
    compactMode = Boolean(isCompact);
    const mults = compactMode
      ? [0.64, 0.88, 1.10, 1.32, 1.52, 1.72]
      : [0.54, 0.76, 0.96, 1.16, 1.34, 1.52];
    const gamma = compactMode ? 0.78 : 0.94;
    const satBoost = compactMode ? 1.26 : 1.10;

    for (let c = 0; c < NUM_COLORS; c++) {
      const rgb = SRC_PALETTE[c];
      let r0 = Math.pow(rgb[0] / 255, gamma) * 255;
      let g0 = Math.pow(rgb[1] / 255, gamma) * 255;
      let b0 = Math.pow(rgb[2] / 255, gamma) * 255;

      const mean = (r0 + g0 + b0) / 3;
      r0 = clamp(mean + (r0 - mean) * satBoost, 0, 255);
      g0 = clamp(mean + (g0 - mean) * satBoost, 0, 255);
      b0 = clamp(mean + (b0 - mean) * satBoost, 0, 255);

      GLOW_PALETTE[c] = `rgba(${Math.round(r0)},${Math.round(g0)},${Math.round(b0)},0.90)`;
      for (let l = 0; l < BRIGHT_LEVELS; l++) {
        const m = mults[l];
        const r = Math.min(255, Math.max(0, Math.round(r0 * m)));
        const g = Math.min(255, Math.max(0, Math.round(g0 * m)));
        const b = Math.min(255, Math.max(0, Math.round(b0 * m)));
        PALETTE[c * BRIGHT_LEVELS + l] = `rgb(${r},${g},${b})`;
      }
    }
  }

  rebuildPalettes(window.innerWidth <= 640);

  const EYE_PAL = Array.isArray(DATA.eyePalette) && DATA.eyePalette.length >= 5
    ? DATA.eyePalette
    : [0, 0, 0, 0, 0];
  const EYE_LID_COLOR = EYE_PAL[0];
  const EYE_LASH_COLOR = EYE_PAL[1];
  const EYE_IRIS_COLOR = EYE_PAL[2];
  const EYE_SCLERA_COLOR = EYE_PAL[3];
  const EYE_CATCH_COLOR = EYE_PAL[4];

  // Deterministic pseudo-random helper
  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // CELL STORAGE (Typed arrays for zero-GC 60 FPS performance)
  // =========================================================================
  const rawCells = DATA.cells;
  const N = rawCells.length;

  const baseX       = new Float32Array(N);
  const baseY       = new Float32Array(N);
  const baseIdx     = new Uint8Array(N);
  const baseLum     = new Uint8Array(N);
  const baseColor   = new Uint16Array(N);
  const regionArr   = new Uint8Array(N);
  const hairWeight  = new Float32Array(N);
  const hairStrand  = new Uint8Array(N);
  const hairZone    = new Uint8Array(N);
  const eyeU        = new Float32Array(N);
  const eyeV        = new Float32Array(N);
  const isHairEdge  = new Uint8Array(N);

  // Per-cell deterministic animation seeds
  const seedA       = new Float32Array(N);
  const seedB       = new Float32Array(N);
  const seedC       = new Float32Array(N);

  // Phase 1 materialization schedule per cell
  const spawnTime   = new Float32Array(N);
  const lockTime    = new Float32Array(N);
  const fallStartY  = new Float32Array(N);
  const fallDriftX  = new Float32Array(N);
  const floatHold   = new Float32Array(N); // >0 for cells that briefly float before locking

  // Interactive cursor spring-damper state per cell
  const curOffX     = new Float32Array(N);
  const curOffY     = new Float32Array(N);
  const curVelX     = new Float32Array(N);
  const curVelY     = new Float32Array(N);

  // Outer hair edge indices for stray drifting hair characters
  const hairEdgeIndices = [];

  for (let i = 0; i < N; i++) {
    const cell = rawCells[i];
    const col = cell[0];
    const row = cell[1];
    const idx = cell[2];
    const lum = cell[3];
    const reg = cell[4];
    const hw  = cell[5] / 100;
    const hs  = cell[6];
    const hz  = cell[7];
    const uOrEdge = cell[8];
    const vInt    = cell[9];
    const colIdx  = cell.length > 10 ? cell[10] : 0;

    baseX[i]      = (col + 0.5) * CELL_W;
    baseY[i]      = (row + 0.5) * CELL_H;
    baseIdx[i]    = idx;
    baseLum[i]    = lum;
    baseColor[i]  = colIdx < NUM_COLORS ? colIdx : 0;
    regionArr[i]  = reg;
    hairWeight[i] = hw;
    hairStrand[i] = hs;
    hairZone[i]   = hz;

    if (reg === R_EYE_L || reg === R_EYE_R) {
      eyeU[i] = uOrEdge / 100;
      eyeV[i] = vInt / 100;
    } else if (reg === R_HAIR && uOrEdge === 1) {
      isHairEdge[i] = 1;
      hairEdgeIndices.push(i);
    }

    const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
    const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
    const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
    seedA[i] = r1;
    seedB[i] = r2;
    seedC[i] = r3;

    // Top-to-bottom progressive materialization across 0.0s – 5.0s
    const rowFrac = row / (ROWS - 1);
    // Organic lateral ripple so each row builds gracefully instead of like a rigid scanline
    const colWave = Math.sin(col * 0.075 + row * 0.04) * 0.14 + (r1 - 0.5) * 0.24;
    const targetT = 0.58 + rowFrac * 4.05 + colWave;
    const fallDur = 0.58 + r2 * 0.68;

    lockTime[i]   = clamp(targetT, 0.35, PHASE1_END - 0.06);
    spawnTime[i]  = Math.max(0.02, lockTime[i] - fallDur);
    fallStartY[i] = -(115 + r3 * 225 + (1 - rowFrac) * 55);
    fallDriftX[i] = (r1 - 0.5) * 56;
    // ~24% of characters briefly hover/float before locking softly into place
    floatHold[i]  = r3 > 0.76 ? (0.14 + (r3 - 0.76) * 0.72) : 0;
  }

  // Pre-allocated flat linked-list draw buffers for main pass (zero per-frame GC)
  const MAX_DRAW = N + 300;
  const bucketHead = new Int32Array(TOTAL_BUCKETS);
  const drawNext   = new Int32Array(MAX_DRAW);
  const drawChar   = new Uint8Array(MAX_DRAW);
  const drawX      = new Float32Array(MAX_DRAW);
  const drawY      = new Float32Array(MAX_DRAW);
  let drawCnt = 0;

  // Pre-allocated color-bucketed glow pass buffer
  const glowHead  = new Int32Array(NUM_COLORS);
  const glowNext  = new Int32Array(N);
  const glowChar  = new Uint8Array(N);
  const glowX     = new Float32Array(N);
  const glowY     = new Float32Array(N);
  let glowCnt = 0;

  // =========================================================================
  // 1. VIEWPORT & CAMERA SYSTEM (Phase 2 Cinematic Face Zoom + Responsive Fit)
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    zoomProgress: 0,

    resize() {
      const vvp = window.visualViewport;
      vw = Math.round(vvp ? vvp.width : window.innerWidth);
      vh = Math.round(vvp ? vvp.height : window.innerHeight);
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + 'px';
      canvas.style.height = vh + 'px';

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      // Compute seamless full-screen base framing:
      // Portrait sits on pure #000000 canvas preserving her exact seated pose.
      const aspect = vw / Math.max(1, vh);
      if (aspect >= 1.28) {
        this.baseScale = Math.min(vh / SRC_H, (vw * 0.88) / SRC_W);
        this.baseOffsetX = Math.max(0, (vw - SRC_W * this.baseScale) * 0.62);
        this.baseOffsetY = vh - SRC_H * this.baseScale;
      } else {
        // Narrow / portrait mobile & tablet screens: keep slight headroom & full seated pose
        this.baseScale = Math.min(vw / SRC_W, (vh * 0.94) / SRC_H);
        this.baseOffsetX = (vw - SRC_W * this.baseScale) * 0.5;
        this.baseOffsetY = vh - SRC_H * this.baseScale;
      }
      rebuildPalettes(vw <= 640 || (CELL_H * this.baseScale) < 4.4);
    },

    update(elapsed) {
      // Phase 2: Smooth cinematic face zoom from 7.0s to 10.4s
      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      const aspect = vw / Math.max(1, vh);
      const isWide = aspect >= 1.28;

      // Target close-up framing: eyes, nose, smile, flowing hair & upper V-neck dress
      const desiredCloseHeight = isWide ? 245 : 250;
      const desiredCloseWidth  = 325;
      const closeScale = Math.min(vh / desiredCloseHeight, vw / desiredCloseWidth);
      const targetScale = isWide
        ? Math.max(this.baseScale * 1.65, Math.min(this.baseScale * 2.65, closeScale))
        : Math.max(this.baseScale * 1.45, Math.min(this.baseScale * 2.30, closeScale));

      // Subtle living micro-breathing drift after zoom settles (never resets to black)
      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.022);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 3.8);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 2.5);

      // Focus point in portrait coordinates: eyes/nose/smile centered smoothly
      const focusX = FACE_CX - 4 + breathPanX;
      const focusY = FACE_CY + 14 + breathPanY;

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const closeAnchorX = isWide ? vw * 0.67 : vw * 0.50;
      const closeAnchorY = isWide ? vh * 0.48 : vh * 0.65;
      const closeOffsetX = closeAnchorX - focusX * finalScale;
      const closeOffsetY = closeAnchorY - focusY * finalScale;

      // Exact match at zp = 0
      const startOX = this.baseOffsetX;
      const startOY = this.baseOffsetY;

      this.scale = finalScale;
      this.offsetX = startOX + (closeOffsetX - startOX) * zp;
      this.offsetY = startOY + (closeOffsetY - startOY) * zp;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  // =========================================================================
  // 2. FALLING AMBIENT DIGITAL DUST (Phase 1 Top-to-Bottom Materialization)
  // =========================================================================
  const INTRO_PARTICLES = 135;
  const introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
    x: 10 + hash01(k * 9.1) * (SRC_W - 20),
    y: -hash01(k * 5.7) * 380,
    speed: 90 + hash01(k * 3.3) * 155,
    swayAmp: 3 + hash01(k * 7.9) * 8,
    swayFreq: 1.2 + hash01(k * 2.1) * 1.8,
    phase: hash01(k * 13.7) * Math.PI * 2,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 5),
    lum: 75 + Math.floor(hash01(k * 19.1) * 115),
    colorIdx: baseColor[Math.floor(hash01(k * 23.7) * N)],
  }));

  // =========================================================================
  // 3. INDEPENDENT LAYER 1: CONTINUOUS FLOWING HAIR + STRAY DRIFT PARTICLES
  // =========================================================================
  const STRAY_COUNT = 54;
  const strayParticles = [];
  if (hairEdgeIndices.length > 0) {
    for (let k = 0; k < STRAY_COUNT; k++) {
      const homeIdx = hairEdgeIndices[Math.floor(hash01(k * 11.7 + 3.1) * hairEdgeIndices.length)];
      strayParticles.push({
        homeIdx,
        phase: hash01(k * 6.3 + 1.9) * 14.0,
        period: 4.8 + hash01(k * 8.9) * 4.4,
        driftX: (baseX[homeIdx] < 600 ? -1 : 1) * (16 + hash01(k * 4.7) * 38),
        driftY: -8 + hash01(k * 15.1) * 34,
        curlFreq: 1.4 + hash01(k * 3.9) * 1.6,
        glyphIdx: 1 + Math.floor(hash01(k * 19.3) * 6),
      });
    }
  }

  // Smooth organic invisible-breeze gust envelope (runs continuously forever)
  function computeWindState(t) {
    // Layered slow harmonic gusts so wind swells & softens organically, never mechanical
    const gust = 0.72
      + 0.28 * Math.sin(t * 0.41)
      + 0.18 * Math.sin(t * 0.73 + 1.4)
      + 0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // =========================================================================
  // 4. INDEPENDENT LAYER 2: REALISTIC ASCII EYES (BLINKING + GAZE TRACKING)
  // =========================================================================
  const eyeSystem = {
    blink: 0,               // 0 = fully open, 1 = fully closed
    blinkState: 'idle',     // 'idle' | 'closing' | 'hold' | 'opening'
    blinkTimer: 0,
    nextBlinkIn: 6.25,      // First natural blink right near end of 2-second reveal!
    doubleBlinkPending: false,
    forcedBlink: null,      // Optional inspection override

    gazeX: 0,               // Normalized horizontal iris shift [-0.28 .. 0.28]
    gazeY: 0,               // Normalized vertical iris shift [-0.18 .. 0.18]
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    update(dt, elapsed, cursor) {
      // 1) Irregular natural blinking state machine
      if (this.forcedBlink !== null) {
        this.blink = this.forcedBlink;
      } else if (elapsed > 4.6) {
        if (this.blinkState === 'idle') {
          this.nextBlinkIn -= dt;
          if (this.nextBlinkIn <= 0) {
            this.blinkState = 'closing';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'closing') {
          const closeDur = 0.078;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / closeDur, 0, 1);
          // Natural smooth ease-in acceleration of upper eyelid
          this.blink = p * p * (2.2 - 1.2 * p);
          if (p >= 1) {
            this.blink = 1;
            this.blinkState = 'hold';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'hold') {
          const holdDur = 0.036;
          this.blinkTimer += dt;
          this.blink = 1;
          if (this.blinkTimer >= holdDur) {
            this.blinkState = 'opening';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'opening') {
          const openDur = 0.145;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / openDur, 0, 1);
          // Smooth silky reopen ease-out
          const inv = 1 - p;
          this.blink = inv * inv * inv;
          if (p >= 1) {
            this.blink = 0;
            this.blinkState = 'idle';
            if (this.doubleBlinkPending) {
              this.doubleBlinkPending = false;
              this.nextBlinkIn = 0.19 + Math.random() * 0.11;
            } else {
              // Natural irregular human blink interval (2.7s – 6.4s)
              this.nextBlinkIn = 2.7 + Math.random() * 3.7;
              this.doubleBlinkPending = Math.random() < 0.17;
            }
          }
        }
      }

      // 2) Subtle eye tracking (follows cursor naturally, plus calm micro-movements when idle)
      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.6;
        // Very subtle contemplative idle glance
        this.idleTargetX = (Math.random() - 0.5) * 0.14;
        this.idleTargetY = (Math.random() - 0.5) * 0.08;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.5, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 4.2) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        // Soft atan curve so nearby cursor tracking feels fluid and distant cursor stays natural
        const cx = Math.atan(dx / 155) * (2 / Math.PI) * 0.27;
        const cy = Math.atan(dy / 135) * (2 / Math.PI) * 0.17;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      // Smooth organic eye-muscle damping
      const lerpRate = 1 - Math.exp(-dt * 5.8);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;

      // Delicate white shimmer around the eyes
      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    // Compute live ASCII luminance & color for an eye cell purely via ASCII structure
    evaluateEyeCell(i, origLum, origColorIdx) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      // Curved almond eyelid sweep boundaries (gently curved downward crescent at closed)
      const lidTop = -1.06 + b * 1.76; // sweeps smoothly top -> lower-middle crescent
      const lidBot =  1.06 - b * 0.18; // subtle natural lower-lid rise

      // Smooth rounded eyelid dome shading: brighter at center-lower dome, softly shaded at corners & upper crease
      const dome = Math.cos(u * 1.25) * 34 + Math.sin((v + 0.55) * 1.25) * 24;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 36;
      const microTex = (seedA[i] - 0.5) * 14;
      const lidSkinLum = clamp(154 + dome - creaseShadow + microTex, 68, 212);

      // 1) Covered by descending upper eyelid
      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, colorIdx: EYE_LID_COLOR, shimmer: 0, isLidSkin: true };
      }

      // 2) Graceful dark eyelash crescent along the moving eyelid edge
      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        // Crisp dark lash arc that preserves the natural almond eye curve when closed
        const lashLum = 8 + edgeDist * edgeDist * 42;
        return { lum: lashLum, colorIdx: EYE_LASH_COLOR, shimmer: 0, isLidSkin: false };
      }

      // 3) Subtle lower lid rise during full blink
      if (b > 0.18 && v > lidBot) {
        return { lum: clamp(lidSkinLum * 0.90, 58, 185), colorIdx: EYE_LID_COLOR, shimmer: 0, isLidSkin: true };
      }

      // 4) Open eye region: original eye ASCII + smooth cursor-tracked iris/catchlight shift
      let lum = origLum;
      let colorIdx = origColorIdx;
      const gx = this.gazeX;
      const gy = this.gazeY;

      // Resting iris center in normalized almond coords
      const restU = -0.05;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew  = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.55, 1.15, dRest);
      const mNew  = 1 - smoothstep(0.55, 1.15, dNew);

      // Transfer iris darkness cleanly from resting position to live gaze position
      const deltaIris = mNew - mRest;
      lum -= deltaIris * 128;

      if (Math.abs(gx) > 0.05 || Math.abs(gy) > 0.05) {
        if (mNew > 0.55) {
          colorIdx = EYE_IRIS_COLOR;
        } else if (deltaIris < -0.15) {
          colorIdx = EYE_SCLERA_COLOR;
        }
      }

      // Subtle sclera luminance balance where iris vacated
      if (deltaIris < -0.08) {
        lum = Math.max(lum, 138 + (-deltaIris) * 58);
      }

      // Delicate specular white catchlight moving softly with her iris
      const catchU = restU + gx + 0.18;
      const catchV = restV + gy - 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.25, (v - catchV) / 0.36);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);
      if (catchAmt > 0.45) {
        colorIdx = EYE_CATCH_COLOR;
      }

      // Delicate white shimmer along eye catchlight & inner eye highlight
      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (64 + 28 * this.shimmerPulse);

      // Soft upper-lid ambient shadow when eyelid is partially closing
      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= (1 - shadowNearLid * 0.35 * b);
      }

      return { lum: clamp(lum, 0, 255), colorIdx, shimmer: shimmerStrength, isLidSkin: false };
    }
  };

  // =========================================================================
  // 5. INDEPENDENT LAYER 5: INTERACTIVE CURSOR + RIPPLE WAVES
  // =========================================================================
  const MAX_RIPPLES = 8;
  const ripples = [];

  const cursor = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    prevPx: -9999,
    prevPy: -9999,
    vx: 0,
    vy: 0,
    speed: 0,
    active: false,
    idleTime: 10,
    rippleCooldown: 0,

    onMove(clientX, clientY) {
      this.sx = clientX;
      this.sy = clientY;
      this.active = true;
      this.idleTime = 0;
    },

    onLeave() {
      this.active = false;
      this.vx = 0;
      this.vy = 0;
      this.speed = 0;
    },

    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);

      if (this.active) {
        const newPx = camera.screenToPortraitX(this.sx);
        const newPy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) {
          this.prevPx = newPx;
          this.prevPy = newPy;
        }
        const rawVx = (newPx - this.prevPx) / Math.max(dt, 0.008);
        const rawVy = (newPy - this.prevPy) / Math.max(dt, 0.008);
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp(rawVx, -900, 900) - this.vx) * damp;
        this.vy += (clamp(rawVy, -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = newPx;
        this.py = newPy;
        this.prevPx = newPx;
        this.prevPy = newPy;

        // Spawn soft concentric ASCII ripple when cursor glides across portrait
        if (this.speed > 55 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: newPx,
            y: newPy,
            radius: 10,
            maxRadius: 95 + Math.min(85, this.speed * 0.14),
            strength: Math.min(1.0, 0.35 + this.speed / 480),
            age: 0,
            life: 0.95,
          });
          this.rippleCooldown = 0.11;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay;
        this.vy *= decay;
        this.speed *= decay;
        this.prevPx = -9999;
        this.prevPy = -9999;
      }

      // Advance active expanding ripple rings
      for (let r = ripples.length - 1; r >= 0; r--) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) {
          ripples.splice(r, 1);
        } else {
          // Ease-out expansion
          rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
        }
      }
    }
  };

  window.addEventListener('pointermove', (e) => cursor.onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener('pointerdown', (e) => {
    if (e.target && e.target.closest && e.target.closest('#audio-hud')) return;
    cursor.onMove(e.clientX, e.clientY);
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: camera.screenToPortraitX(e.clientX),
      y: camera.screenToPortraitY(e.clientY),
      radius: 8,
      maxRadius: 155,
      strength: 1.0,
      age: 0,
      life: 1.1,
    });
  }, { passive: true });
  window.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'touch') cursor.onLeave();
  }, { passive: true });
  window.addEventListener('pointercancel', (e) => {
    if (e.pointerType === 'touch') cursor.onLeave();
  }, { passive: true });
  window.addEventListener('pointerleave', () => cursor.onLeave(), { passive: true });
  window.addEventListener('blur', () => cursor.onLeave(), { passive: true });

  // =========================================================================
  // 6. POST-ZOOM FALLING ASCII TEXT: "Happy Birthday! Chikkiii 🫶🏻" (Left)
  // =========================================================================
  const birthdayTextSystem = (() => {
    const TW = 380;
    const TH = 250;
    const STEP = 2;
    const BDAY_COLORS = [
      [248, 228, 212], // 0: luminous ivory-cream
      [242, 214, 196], // 1: warm cream
      [234, 198, 182], // 2: soft peach-ivory
      [246, 212, 202], // 3: blush highlight
      [236, 174, 178], // 4: warm rose
      [224, 134, 150], // 5: rose-burgundy
      [204, 96, 124],  // 6: rich burgundy-rose
      [184, 74, 106],  // 7: deep maroon-rose
    ];
    const BDAY_BRIGHT = [0.62, 0.84, 1.04, 1.24, 1.42, 1.60];
    const BDAY_BUCKETS = BDAY_COLORS.length * BDAY_BRIGHT.length;
    const BDAY_PALETTE = new Array(BDAY_BUCKETS);
    for (let c = 0; c < BDAY_COLORS.length; c++) {
      const [r0, g0, b0] = BDAY_COLORS[c];
      for (let l = 0; l < BDAY_BRIGHT.length; l++) {
        const m = BDAY_BRIGHT[l];
        BDAY_PALETTE[c * BDAY_BRIGHT.length + l] =
          `rgb(${Math.min(255, Math.round(r0 * m))},${Math.min(255, Math.round(g0 * m))},${Math.min(255, Math.round(b0 * m))})`;
      }
    }

    const offCanvas = document.createElement('canvas');
    offCanvas.width = TW;
    offCanvas.height = TH;
    const offCtx = offCanvas.getContext('2d');

    let count = 0;
    let boxX = 0, boxY = 0, boxScale = 1;
    let bx, by, baseCh, baseCol, baseLumArr, sTime, lTime, fStartY, fDriftX, fHold;
    let sA, sB, sC, offXArr, offYArr, velXArr, velYArr;
    let bHead = new Int32Array(BDAY_BUCKETS);
    let dNext, dChar, dX, dY;
    let gX, gY, gCh, gCnt = 0;

    // Heart-hands emoji (🫶🏻) animated particle synced to end of "Chikkiii"
    let emojiTargetX = TW * 0.78;
    let emojiTargetY = 198;
    const emojiLock = BDAY_END - 0.14;
    const emojiSpawn = emojiLock - 0.68;
    const emojiFallY = -145;
    const emojiDriftX = 16;
    let emojiOffX = 0, emojiOffY = 0, emojiVelX = 0, emojiVelY = 0;

    // Ambient falling dust motes during text reveal (10.6s - 14.2s)
    const DUST_COUNT = 45;
    const dust = Array.from({ length: DUST_COUNT }, (_, k) => ({
      x: 16 + hash01(k * 7.1 + 50) * (TW - 32),
      y: -hash01(k * 4.3 + 50) * 180,
      speed: 65 + hash01(k * 3.7 + 50) * 95,
      swayAmp: 2.5 + hash01(k * 6.9 + 50) * 5.5,
      swayFreq: 1.2 + hash01(k * 2.3 + 50) * 1.6,
      phase: hash01(k * 11.3 + 50) * Math.PI * 2,
      glyphIdx: 1 + Math.floor(hash01(k * 15.7 + 50) * 5),
      colorIdx: Math.floor(hash01(k * 19.3 + 50) * BDAY_COLORS.length),
      lum: 90 + Math.floor(hash01(k * 17.9 + 50) * 110),
    }));

    function sampleGlyphs() {
      offCtx.clearRect(0, 0, TW, TH);
      offCtx.fillStyle = '#ffffff';
      offCtx.textAlign = 'center';
      offCtx.textBaseline = 'middle';

      const stylishFont = 'italic 400 66px "Cormorant Garamond", "Gabriola", "Palatino Linotype", Georgia, serif';
      offCtx.font = stylishFont;
      offCtx.fillText('Happy', TW * 0.5, 54);

      offCtx.font = 'italic 400 72px "Cormorant Garamond", "Gabriola", "Palatino Linotype", Georgia, serif';
      offCtx.fillText('Birthday!', TW * 0.5, 124);

      // Unique stunning flowing script for "Chikkiii" + dedicated space for "🫶🏻"
      const nameFont = '"Great Vibes", "Segoe Script", "Snell Roundhand", "Apple Chancery", cursive';
      let nameSize = 64;
      offCtx.font = `400 ${nameSize}px ${nameFont}`;
      const emojiPad = 48;
      while (nameSize > 36 && offCtx.measureText('Chikkiii').width + emojiPad > TW * 0.88) {
        nameSize -= 2;
        offCtx.font = `400 ${nameSize}px ${nameFont}`;
      }
      const nameW = offCtx.measureText('Chikkiii').width;
      const nameCenterX = TW * 0.5 - emojiPad * 0.45;
      offCtx.fillText('Chikkiii', nameCenterX, 198);

      emojiTargetX = nameCenterX + nameW * 0.5 + 26;
      emojiTargetY = 198;

      const imgData = offCtx.getImageData(0, 0, TW, TH).data;
      const pts = [];
      for (let y = 0; y < TH; y += STEP) {
        const thresh = y >= 160 ? 60 : 76;
        for (let x = 0; x < TW; x += STEP) {
          const a = imgData[(y * TW + x) * 4 + 3];
          if (a > thresh) {
            pts.push(x, y, a);
          }
        }
      }

      count = pts.length / 3;
      bx = new Float32Array(count);
      by = new Float32Array(count);
      baseCh = new Uint8Array(count);
      baseCol = new Uint8Array(count);
      baseLumArr = new Uint8Array(count);
      sTime = new Float32Array(count);
      lTime = new Float32Array(count);
      fStartY = new Float32Array(count);
      fDriftX = new Float32Array(count);
      fHold = new Float32Array(count);
      sA = new Float32Array(count);
      sB = new Float32Array(count);
      sC = new Float32Array(count);
      offXArr = new Float32Array(count);
      offYArr = new Float32Array(count);
      velXArr = new Float32Array(count);
      velYArr = new Float32Array(count);

      const maxD = count + DUST_COUNT;
      dNext = new Int32Array(maxD);
      dChar = new Uint8Array(maxD);
      dX = new Float32Array(maxD);
      dY = new Float32Array(maxD);
      gX = new Float32Array(count);
      gY = new Float32Array(count);
      gCh = new Uint8Array(count);

      for (let i = 0; i < count; i++) {
        const px = pts[i * 3];
        const py = pts[i * 3 + 1];
        const alpha = pts[i * 3 + 2];

        bx[i] = px;
        by[i] = py;

        const normA = clamp((alpha - 76) / 179, 0, 1);
        baseCh[i] = clamp(Math.round(1 + normA * (RAMP_LEN - 7)), 1, RAMP_LEN - 5);
        baseLumArr[i] = Math.round(145 + normA * 105);

        // Three-line color harmony matching portrait's warm ivory & rose-burgundy palette
        if (py < 92) {
          const tTop = clamp((py - 28) / 56, 0, 1);
          baseCol[i] = tTop < 0.35 ? 0 : tTop < 0.7 ? 1 : 2;
        } else if (py < 162) {
          const tMid = clamp((py - 96) / 58, 0, 1);
          baseCol[i] = 3 + clamp(Math.floor(tMid * 5), 0, 4);
        } else {
          const tBot = clamp((py - 166) / 58, 0, 1);
          baseCol[i] = tBot < 0.4 ? 0 : tBot < 0.75 ? 1 : 3;
        }

        const r1 = hash01(i * 1.37 + py * 5.3 + px * 2.9 + 100);
        const r2 = hash01(i * 2.91 + px * 9.7 + py * 1.9 + 100);
        const r3 = hash01(i * 4.13 + py * 6.1 + px * 11.1 + 100);
        sA[i] = r1;
        sB[i] = r2;
        sC[i] = r3;

        const rowFrac = py / TH;
        const colWave = Math.sin(px * 0.08 + py * 0.04) * 0.12 + (r1 - 0.5) * 0.22;
        const targetT = BDAY_START + 0.38 + rowFrac * 2.95 + colWave;
        const fallDur = 0.52 + r2 * 0.56;

        lTime[i] = clamp(targetT, BDAY_START + 0.25, BDAY_END - 0.05);
        sTime[i] = Math.max(BDAY_START + 0.02, lTime[i] - fallDur);
        fStartY[i] = -(95 + r3 * 185 + (1 - rowFrac) * 45);
        fDriftX[i] = (r1 - 0.5) * 42;
        fHold[i] = r3 > 0.76 ? (0.14 + (r3 - 0.76) * 0.72) : 0;
      }
    }

    sampleGlyphs();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => sampleGlyphs());
    }

    return {
      count: () => count,
      resize(width, height) {
        const aspect = width / Math.max(1, height);
        if (aspect >= 1.28) {
          const boxW = Math.min(width * 0.48, height * 0.84);
          boxScale = boxW / TW;
          const boxH = TH * boxScale;
          boxX = width * 0.055 + (width * 0.48 - boxW) * 0.5;
          boxY = height * 0.48 - boxH * 0.52;
        } else {
          boxScale = Math.min((width * 0.88) / TW, (height * 0.30) / TH);
          boxX = (width - TW * boxScale) * 0.5;
          boxY = Math.max(16, height * 0.045);
        }
      },

      render(mainCtx, elapsed, dt, cur, width, height) {
        if (elapsed < BDAY_START || count === 0) return null;

        bHead.fill(-1);
        let dCnt = 0;
        gCnt = 0;

        const springK = 28.0;
        const damping = Math.exp(-dt * 7.8);
        const postBday = smoothstep(BDAY_END - 0.6, BDAY_END + 1.2, elapsed);
        const breathY = Math.sin(elapsed * 1.15 - 0.4) * 1.4 * postBday;
        const interactRamp = smoothstep(BDAY_START + 1.2, BDAY_END, elapsed);
        const curRadiusScreen = 78;
        const curRadiusSq = curRadiusScreen * curRadiusScreen;

        function pushTextDraw(colIdx, ratio, chIdx, sx, sy) {
          let bLevel = 3;
          if (ratio < 0.55) bLevel = 0;
          else if (ratio < 0.76) bLevel = 1;
          else if (ratio < 0.94) bLevel = 2;
          else if (ratio < 1.12) bLevel = 3;
          else if (ratio < 1.30) bLevel = 4;
          else bLevel = 5;
          const bIdx = colIdx * BDAY_BRIGHT.length + bLevel;
          const node = dCnt++;
          dChar[node] = chIdx;
          dX[node] = sx;
          dY[node] = sy;
          dNext[node] = bHead[bIdx];
          bHead[bIdx] = node;
        }

        for (let i = 0; i < count; i++) {
          const tSpawn = sTime[i];
          if (elapsed < tSpawn) continue;

          const tLock = lTime[i];
          let lx = bx[i];
          let ly = by[i];
          let lum = baseLumArr[i];
          let chIdx = baseCh[i];
          let extraGlow = 0;

          if (elapsed < tLock) {
            const dur = tLock - tSpawn;
            const p = clamp((elapsed - tSpawn) / dur, 0, 1);
            const hold = fHold[i];

            if (hold > 0 && p > 1 - hold) {
              const hp = (p - (1 - hold)) / hold;
              const hoverEase = 1 - smootherstep(0, 1, hp);
              lx += Math.sin(elapsed * 9.5 + sA[i] * 20) * 2.2 * hoverEase;
              ly += Math.cos(elapsed * 7.5 + sB[i] * 20) * 1.9 * hoverEase - 3.5 * hoverEase;
              lum *= (0.72 + 0.28 * hp);
            } else {
              const fp = hold > 0 ? p / (1 - hold) : p;
              const inv = 1 - fp;
              const fallEase = inv * inv * inv;
              ly += fStartY[i] * fallEase;
              lx += fDriftX[i] * fallEase + Math.sin(fp * Math.PI * 2 + sA[i] * 6.28) * 3.0 * inv;
              lum *= smoothstep(0.0, 0.22, fp) * (0.45 + 0.55 * fp);
            }

            if (p < 0.82) {
              const gStep = Math.floor(elapsed * 14 + sB[i] * 10) % FALL_GLYPHS.length;
              chIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, chIdx))));
            }
          } else {
            const sinceLock = elapsed - tLock;
            if (sinceLock < 0.42) {
              const gleam = 1 - sinceLock / 0.42;
              const g2 = gleam * gleam;
              lum = Math.min(255, lum + g2 * 65);
              extraGlow += g2 * 0.5;
            } else {
              const flicker = Math.sin(elapsed * (1.7 + sA[i] * 2.4) + sB[i] * 62.8);
              lum = clamp(lum + flicker * 10, 80, 255);
            }
          }

          let sx = boxX + lx * boxScale;
          let sy = boxY + ly * boxScale + breathY;

          // Interactive cursor repulsion in screen space
          let fx = 0, fy = 0;
          if (interactRamp > 0.01 && elapsed >= tLock && cur.active) {
            const dx = sx - cur.sx;
            const dy = sy - cur.sy;
            const d2 = dx * dx + dy * dy;
            if (d2 < curRadiusSq && d2 > 0.001) {
              const dist = Math.sqrt(d2);
              const falloff = 1 - dist / curRadiusScreen;
              const sf = falloff * falloff * (3 - 2 * falloff);
              const push = 220 * sf * interactRamp;
              fx += (dx / dist) * push;
              fy += (dy / dist) * push;
              lum = clamp(lum + sf * 32, 0, 255);
              extraGlow += sf * 0.35;
            }
          }

          const vx = (velXArr[i] + (fx - offXArr[i] * springK) * dt) * damping;
          const vy = (velYArr[i] + (fy - offYArr[i] * springK) * dt) * damping;
          let ox = offXArr[i] + vx * dt;
          let oy = offYArr[i] + vy * dt;
          const dMag = Math.hypot(ox, oy);
          if (dMag > 16) {
            const s = 16 / dMag;
            ox *= s;
            oy *= s;
          }
          velXArr[i] = vx;
          velYArr[i] = vy;
          offXArr[i] = ox;
          offYArr[i] = oy;

          sx += ox;
          sy += oy;
          if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;

          pushTextDraw(baseCol[i], lum / Math.max(1, baseLumArr[i]), chIdx, sx, sy);

          if ((lum > 195 || extraGlow > 0.18) && gCnt < count) {
            gX[gCnt] = sx;
            gY[gCnt] = sy;
            gCh[gCnt] = chIdx;
            gCnt++;
          }
        }

        // Ambient falling digital particles ahead of the text frontier
        if (elapsed < BDAY_END + 0.35) {
          const bElapsed = elapsed - BDAY_START;
          const bDur = BDAY_END - BDAY_START;
          const dustFade = smoothstep(0.0, 0.4, bElapsed) * (1 - smoothstep(bDur - 0.85, bDur + 0.2, bElapsed));
          const frontierY = clamp((bElapsed / (bDur - 0.2)) * TH, 0, TH);
          for (let k = 0; k < DUST_COUNT; k++) {
            const dp = dust[k];
            const py = ((dp.y + bElapsed * dp.speed) % (TH + 60)) - 30;
            const distAhead = py - frontierY;
            if (distAhead > 55 || py < -20) continue;
            const localFade = dustFade * (1 - smoothstep(10, 55, distAhead));
            const lum = dp.lum * localFade;
            if (lum < 22) continue;

            const px = dp.x + Math.sin(bElapsed * dp.swayFreq + dp.phase) * dp.swayAmp;
            const sx = boxX + px * boxScale;
            const sy = boxY + py * boxScale;
            if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;

            pushTextDraw(dp.colorIdx, lum / 140, dp.glyphIdx, sx, sy);
          }
        }

        const tFontSize = Math.max(2.1, STEP * boxScale * (width <= 640 ? 1.14 : 1.06));
        const tWeight = width <= 640 ? '600' : '500';
        mainCtx.font = `${tWeight} ${tFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
        mainCtx.textAlign = 'center';
        mainCtx.textBaseline = 'middle';

        for (let b = 0; b < BDAY_BUCKETS; b++) {
          let node = bHead[b];
          if (node === -1) continue;
          mainCtx.fillStyle = BDAY_PALETTE[b];
          while (node !== -1) {
            mainCtx.fillText(RAMP[dChar[node]], dX[node], dY[node]);
            node = dNext[node];
          }
        }

        // Render falling/glowing "🫶🏻" heart-hands right beside "Chikkiii"
        if (elapsed >= emojiSpawn) {
          let elx = emojiTargetX;
          let ely = emojiTargetY;
          let eAlpha = 1.0;
          let eScalePop = 1.0;

          if (elapsed < emojiLock) {
            const p = clamp((elapsed - emojiSpawn) / (emojiLock - emojiSpawn), 0, 1);
            const inv = 1 - p;
            const fallEase = inv * inv * inv;
            ely += emojiFallY * fallEase;
            elx += emojiDriftX * fallEase + Math.sin(p * Math.PI * 2) * 3.0 * inv;
            eAlpha = smoothstep(0.0, 0.25, p) * (0.5 + 0.5 * p);
          } else {
            const sinceLock = elapsed - emojiLock;
            if (sinceLock < 0.45) {
              const g = 1 - sinceLock / 0.45;
              eScalePop = 1.0 + g * g * 0.16;
            }
          }

          let esx = boxX + elx * boxScale;
          let esy = boxY + ely * boxScale + breathY;

          let efx = 0, efy = 0;
          if (interactRamp > 0.01 && elapsed >= emojiLock && cur.active) {
            const dx = esx - cur.sx;
            const dy = esy - cur.sy;
            const d2 = dx * dx + dy * dy;
            if (d2 < curRadiusSq && d2 > 0.001) {
              const dist = Math.sqrt(d2);
              const falloff = 1 - dist / curRadiusScreen;
              const sf = falloff * falloff * (3 - 2 * falloff);
              const push = 220 * sf * interactRamp;
              efx += (dx / dist) * push;
              efy += (dy / dist) * push;
            }
          }
          emojiVelX = (emojiVelX + (efx - emojiOffX * springK) * dt) * damping;
          emojiVelY = (emojiVelY + (efy - emojiOffY * springK) * dt) * damping;
          emojiOffX = clamp(emojiOffX + emojiVelX * dt, -16, 16);
          emojiOffY = clamp(emojiOffY + emojiVelY * dt, -16, 16);
          esx += emojiOffX;
          esy += emojiOffY;

          const eSize = Math.max(14, 34 * boxScale * eScalePop);
          mainCtx.save();
          mainCtx.globalAlpha = eAlpha;
          mainCtx.shadowColor = 'rgba(232, 148, 166, 0.55)';
          mainCtx.shadowBlur = 12;
          mainCtx.font = `400 ${eSize.toFixed(1)}px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`;
          mainCtx.textAlign = 'center';
          mainCtx.textBaseline = 'middle';
          mainCtx.fillText('\u{1FAF6}\u{1F3FB}', esx, esy);
          mainCtx.restore();
        }

        return { gCnt, gX, gY, gCh, tFontSize };
      },
    };
  })();

  // =========================================================================
  // 7. AMBIENT FLOATING BOKEH SPARKLES (Post-Reveal Romantic Atmosphere)
  // =========================================================================
  const AMBIENT_SPARKLES = 28;
  const ambientSparkles = Array.from({ length: AMBIENT_SPARKLES }, (_, k) => ({
    nx: hash01(k * 7.3 + 201),
    ny: hash01(k * 11.9 + 201),
    speedY: 0.008 + hash01(k * 5.1 + 201) * 0.014,
    swayAmp: 10 + hash01(k * 3.7 + 201) * 18,
    swayFreq: 0.45 + hash01(k * 2.9 + 201) * 0.65,
    phase: hash01(k * 13.1 + 201) * Math.PI * 2,
    glyph: ['.', '+', '*', ':', '~'][Math.floor(hash01(k * 17.7 + 201) * 5)],
    color: k % 3 === 0 ? 'rgba(224,134,150,' : k % 3 === 1 ? 'rgba(246,216,198,' : 'rgba(250,236,224,',
    sizeScale: 0.75 + hash01(k * 19.3 + 201) * 0.65,
  }));

  function renderAmbientSparkles(mainCtx, elapsed, width, height) {
    if (elapsed < 5.8) return;
    const ramp = smoothstep(5.8, 9.2, elapsed);
    const baseSize = clamp(Math.min(width, height) * 0.014, 7, 13);
    mainCtx.textAlign = 'center';
    mainCtx.textBaseline = 'middle';

    for (let k = 0; k < AMBIENT_SPARKLES; k++) {
      const sp = ambientSparkles[k];
      const yFrac = ((sp.ny - (elapsed - 5.8) * sp.speedY) % 1.0 + 1.0) % 1.0;
      const sx = sp.nx * width + Math.sin(elapsed * sp.swayFreq + sp.phase) * sp.swayAmp;
      const sy = yFrac * height;
      const twinkle = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(elapsed * 1.6 + sp.phase * 2.0));
      const alpha = 0.38 * ramp * twinkle;
      if (alpha < 0.04) continue;

      mainCtx.font = `500 ${(baseSize * sp.sizeScale).toFixed(1)}px "SF Mono", "Menlo", "Consolas", monospace`;
      mainCtx.fillStyle = `${sp.color}${alpha.toFixed(3)})`;
      mainCtx.fillText(sp.glyph, sx, sy);
    }
  }

  // =========================================================================
  // MAIN SIMULATION & RENDER LOOP (60 FPS)
  // =========================================================================
  const origResize = camera.resize.bind(camera);
  camera.resize = () => {
    origResize();
    birthdayTextSystem.resize(vw, vh);
  };
  camera.resize();
  window.addEventListener('resize', () => camera.resize());
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => camera.resize());
  }
  window.addEventListener('orientationchange', () => setTimeout(() => camera.resize(), 120));

  let startTime = performance.now();
  let lastTime = startTime;
  let manualElapsed = null;

  function renderFrame(now) {
    const rawDt = (now - lastTime) * 0.001;
    const dt = clamp(rawDt, 0.001, 0.05);
    lastTime = now;

    const elapsed = manualElapsed !== null ? manualElapsed : (now - startTime) * 0.001;

    // Update independent top-level systems
    camera.update(elapsed);
    cursor.update(dt);
    eyeSystem.update(dt, elapsed, cursor);
    if (window.PORTRAIT_AUDIO && manualElapsed === null) {
      window.PORTRAIT_AUDIO.sync(elapsed);
    }

    const wind = computeWindState(elapsed);
    // Smoothly ramp hair breeze from gentle whisper during assembly to full continuous flow
    const hairFlowStrength = smoothstep(0.6, 5.4, elapsed);
    // Subtle living breathing cycle (Layer 3: Face / Hand / Body)
    const liveRamp = smoothstep(3.8, 6.2, elapsed);
    const breathPhase = elapsed * 1.15; // ~5.46s calm human breath
    const bodyBreathY = Math.sin(breathPhase) * 0.72 * liveRamp;
    const handBreathY = Math.sin(breathPhase - 0.35) * 0.44 * liveRamp;
    const faceBreathY = Math.sin(breathPhase - 0.55) * 0.28 * liveRamp;
    const faceBreathX = Math.sin(elapsed * 0.42) * 0.16 * liveRamp;

    // Reset per-frame draw buckets
    bucketHead.fill(-1);
    glowHead.fill(-1);
    drawCnt = 0;
    glowCnt = 0;

    function pushDraw(colorIdx, ratio, chIdx, sx, sy) {
      if (drawCnt >= MAX_DRAW) return;
      let bLevel = 3;
      if (ratio < 0.52) bLevel = 0;
      else if (ratio < 0.72) bLevel = 1;
      else if (ratio < 0.91) bLevel = 2;
      else if (ratio < 1.09) bLevel = 3;
      else if (ratio < 1.28) bLevel = 4;
      else bLevel = 5;
      const bIdx = colorIdx * BRIGHT_LEVELS + bLevel;
      const node = drawCnt++;
      drawChar[node] = chIdx;
      drawX[node] = sx;
      drawY[node] = sy;
      drawNext[node] = bucketHead[bIdx];
      bucketHead[bIdx] = node;
    }

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const interactRamp = smoothstep(2.5, 5.2, elapsed);
    const curRadius = 96;
    const curRadiusSq = curRadius * curRadius;

    // Spring constants for smooth character scatter & return
    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);

    // -----------------------------------------------------------------------
    // PER-CELL INDEPENDENT LAYER EVALUATION
    // -----------------------------------------------------------------------
    for (let i = 0; i < N; i++) {
      const tSpawn = spawnTime[i];
      if (elapsed < tSpawn) continue;

      const reg = regionArr[i];
      const bx = baseX[i];
      const by = baseY[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      const bLum = baseLum[i];
      let lum = bLum;
      let charIdx = baseIdx[i];
      let colorIdx = baseColor[i];
      let extraGlow = 0;

      // ---- PHASE 1: PORTRAIT MATERIALIZATION ----
      let matAlpha = 1.0;
      if (elapsed < tLock) {
        const dur = tLock - tSpawn;
        const p = clamp((elapsed - tSpawn) / dur, 0, 1);
        const hold = floatHold[i];

        if (hold > 0 && p > 1 - hold) {
          // Gently float near target position before locking in
          const hp = (p - (1 - hold)) / hold;
          const hoverEase = 1 - smootherstep(0, 1, hp);
          px += Math.sin(elapsed * 9.5 + seedA[i] * 20) * 3.8 * hoverEase;
          py += Math.cos(elapsed * 7.5 + seedB[i] * 20) * 3.2 * hoverEase - 5.5 * hoverEase;
          matAlpha = 0.72 + 0.28 * hp;
        } else {
          const fp = hold > 0 ? p / (1 - hold) : p;
          // Smooth cubic deceleration fall from above
          const inv = 1 - fp;
          const fallEase = inv * inv * inv;
          py += fallStartY[i] * fallEase;
          px += fallDriftX[i] * fallEase + Math.sin(fp * Math.PI * 2 + seedA[i] * 6.28) * 5.0 * inv;
          matAlpha = smoothstep(0.0, 0.22, fp) * (0.45 + 0.55 * fp);
        }

        // Cycle subtly through delicate falling ASCII characters before settling
        if (p < 0.82) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, charIdx))));
        }
        lum = Math.max(lum, 150) * matAlpha;
      } else {
        // Brief silver arrival gleam right as the character locks into its home slot
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.42) {
          const gleam = (1 - sinceLock / 0.42);
          const g2 = gleam * gleam;
          lum = Math.min(255, lum + g2 * 65);
          extraGlow += g2 * 0.45;
        }
      }

      // ---- INDEPENDENT LAYER 1: CONTINUOUS FLOWING HAIR ----
      if (reg === R_HAIR) {
        const hw = hairWeight[i] * hairFlowStrength;
        const hs = hairStrand[i];
        const hz = hairZone[i];
        const strandPhase = hs * 0.78 + seedA[i] * 0.35;

        let waveX = 0;
        let waveY = 0;
        let waveCrest = 0;

        if (hz === 0) {
          // Crown hair: delicate anchored breeze sway
          const w1 = Math.sin(by * 0.022 - elapsed * 1.45 + strandPhase);
          waveX = w1 * 3.6 * hw * wind.gust;
          waveY = Math.cos(by * 0.022 - elapsed * 1.45 + strandPhase) * 1.2 * hw;
          waveCrest = w1;
        } else if (hz === 1) {
          // Long sweeping left cascade: rich traveling waves from top of head to ends
          const w1 = Math.sin(by * 0.0175 - elapsed * 1.85 + strandPhase);
          const w2 = Math.sin(by * 0.036  - elapsed * 2.95 + strandPhase * 1.65);
          const w3 = Math.sin(by * 0.0105 - elapsed * 1.02 + hs * 0.42);
          waveX = (w1 * 9.8 + w2 * 3.6 + w3 * 5.8 * wind.gust + wind.crossDraft * 3.2) * hw;
          waveY = (Math.cos(by * 0.0175 - elapsed * 1.85 + strandPhase) * 2.5 + w2 * 1.1) * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else if (hz === 2) {
          // Right cascade: independent frequency & breeze cadence
          const w1 = Math.sin(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9);
          const w2 = Math.sin(by * 0.039  - elapsed * 2.68 + strandPhase * 1.4);
          waveX = (w1 * 7.2 + w2 * 2.9 + wind.crossDraft * 2.4) * hw * wind.gust;
          waveY = Math.cos(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9) * 2.1 * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else {
          // Shoulder-level hair strands (hz === 3 left shoulder, hz === 4 right shoulder):
          // Move independently with shorter wavelength and organic curl flutter
          const dirSign = hz === 3 ? -1 : 1;
          const w1 = Math.sin(by * 0.027 - elapsed * 2.28 + strandPhase * 1.25 + dirSign * 0.9);
          const w2 = Math.cos(by * 0.048 - elapsed * 3.35 + seedB[i] * 6.28);
          waveX = (w1 * 6.6 + w2 * 2.6) * hw * wind.gust;
          waveY = (Math.cos(by * 0.027 - elapsed * 2.28 + strandPhase) * 2.4) * hw;
          waveCrest = 0.6 * w1 + 0.4 * w2;
        }

        px += waveX;
        py += waveY;

        // Subtle ASCII character rippling & silver sheen along traveling wave crests
        if (elapsed >= tLock && charIdx > 0) {
          const lumRipple = waveCrest * 26 * hw;
          lum = clamp(lum + lumRipple, 28, 255);
          const idxShift = Math.round(waveCrest * 1.65 * hw);
          charIdx = clamp(charIdx + idxShift, 1, RAMP_LEN - 1);
          if (waveCrest > 0.62 && lum > 155) {
            extraGlow += (waveCrest - 0.62) * 0.45 * hw;
          }
        }

      // ---- INDEPENDENT LAYER 2: REALISTIC ASCII EYES ----
      } else if (reg === R_EYE_L || reg === R_EYE_R) {
        px += faceBreathX;
        py += faceBreathY;
        if (elapsed >= tLock) {
          const res = eyeSystem.evaluateEyeCell(i, lum, colorIdx);
          lum = res.lum;
          colorIdx = res.colorIdx;
          if (lum < 14) {
            charIdx = 0;
          } else if (res.isLidSkin) {
            const lidStep = clamp(Math.floor(((lum - 48) / 172) * (LID_SKIN_RAMP.length - 1)), 0, LID_SKIN_RAMP.length - 1);
            charIdx = LID_SKIN_RAMP[lidStep];
          } else {
            charIdx = clamp(Math.floor(Math.pow(lum / 255, 0.92) * (RAMP_LEN - 1)), 1, RAMP_LEN - 1);
          }
          extraGlow += res.shimmer * 0.78;
        }

      // ---- INDEPENDENT LAYER 3: SUBTLE LIVING FACE / HAND / BODY ----
      } else if (reg === R_FACE || reg === R_BINDI) {
        px += faceBreathX;
        py += faceBreathY;
      } else if (reg === R_HAND) {
        px += faceBreathX * 0.55;
        py += handBreathY;
      } else if (reg === R_BODY) {
        py += bodyBreathY;
      }

      // ---- INDEPENDENT LAYER 4: GENTLE ASCII FLICKER & HIGHLIGHT SHIMMER ----
      if (elapsed >= tLock && charIdx > 0 && reg !== R_BINDI && reg !== R_EYE_L && reg !== R_EYE_R) {
        const flicker = Math.sin(elapsed * (1.8 + seedA[i] * 2.9) + seedB[i] * 62.8);
        // Keep face crisp & steady after zoom; let hair & dress highlights shimmer gently
        const hiWeight = reg === R_FACE ? 0.30 : (lum > 155 ? 1.0 : 0.42);
        lum = clamp(lum + flicker * 11 * hiWeight, 22, 255);
        // Occasional delicate 1-step ASCII glyph micro-shimmer on non-face highlights
        if (reg !== R_FACE && seedC[i] > 0.86 && lum > 135 && flicker > 0.82) {
          charIdx = clamp(charIdx + (seedA[i] > 0.5 ? 1 : -1), 1, RAMP_LEN - 1);
        }
      }

      // ---- INDEPENDENT LAYER 5: INTERACTIVE CURSOR DISPLACEMENT & RIPPLES ----
      let forceX = 0;
      let forceY = 0;
      let rippleGlint = 0;

      if (interactRamp > 0.01 && elapsed >= tLock) {
        // Region responsiveness: hair flows generously; core face/eyes stay gentle & recognizable
        const resp = reg === R_HAIR ? 1.72
          : (reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 0.24
          : reg === R_FACE ? 0.42
          : 0.92;

        // 1) Localized smooth repulsion + soft directional wake around cursor
        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const falloff = 1 - dist / curRadius;
            const smoothF = falloff * falloff * (3 - 2 * falloff);
            const nx = dx / dist;
            const ny = dy / dist;

            // Gentle radial parting + soft tangential swirl
            const push = 310 * smoothF * resp * interactRamp;
            forceX += nx * push - ny * push * 0.16;
            forceY += ny * push + nx * push * 0.16;

            // Hair catches subtle directional air-current from cursor velocity
            if (reg === R_HAIR && cursor.speed > 12) {
              const drag = smoothF * 0.52 * hairWeight[i] * interactRamp;
              forceX += cursor.vx * drag;
              forceY += cursor.vy * drag;
            }

            rippleGlint += smoothF * 28 * resp;
          }
        }

        // 2) Expanding concentric ripple rings
        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 26 && dist > 1) {
            const wave = Math.cos((band / 26) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * wave * wave;
            const nx = dx / dist;
            const ny = dy / dist;
            const rPush = 240 * env * resp * interactRamp;
            forceX += nx * rPush;
            forceY += ny * rPush;
            rippleGlint += env * 34;
          }
        }
      }

      // Spring-damper integration (always pulls characters smoothly back to 0,0)
      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;

      // Safety clamp so face identity is never distorted
      const maxDisp = reg === R_HAIR ? 34 : (reg === R_FACE || reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 7.5 : 20;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) {
        const s = maxDisp / dMag;
        ox *= s;
        oy *= s;
      }

      curVelX[i] = vx;
      curVelY[i] = vy;
      curOffX[i] = ox;
      curOffY[i] = oy;

      px += ox;
      py += oy;

      if (rippleGlint > 0.5 && charIdx > 0) {
        lum = clamp(lum + rippleGlint, 0, 255);
        extraGlow += Math.min(0.45, rippleGlint / 90);
      }

      if (charIdx <= 0 || lum < 16) continue;

      // Project to screen space
      const sx = offX + px * scale;
      const sy = offY + py * scale;

      // Frustum cull (vital for crisp 60 FPS during close-up zoom!)
      if (sx < -24 || sx > vw + 24 || sy < -24 || sy > vh + 24) continue;

      // Assign into full-color palette x brightness bucket
      const ratio = lum / Math.max(1, bLum);
      pushDraw(colorIdx, ratio, charIdx, sx, sy);

      // Subtle color-matched glow contribution (broader threshold on compact mobile screens for richer color)
      const glowLumThresh = compactMode ? 142 : 186;
      if (lum > glowLumThresh || extraGlow > 0.16) {
        const gStrength = clamp(((lum - (glowLumThresh - 10)) / 75) * 0.55 + extraGlow, 0.12, 1.0);
        if (gStrength > 0.20 && glowCnt < N) {
          const gNode = glowCnt++;
          glowChar[gNode] = charIdx;
          glowX[gNode] = sx;
          glowY[gNode] = sy;
          glowNext[gNode] = glowHead[colorIdx];
          glowHead[colorIdx] = gNode;
        }
      }
    }

    // -----------------------------------------------------------------------
    // PHASE 1 AMBIENT FALLING DIGITAL PARTICLES (fades out cleanly by 5.0s)
    // -----------------------------------------------------------------------
    if (elapsed < PHASE1_END + 0.35) {
      const dustFade = smoothstep(0.0, 0.45, elapsed) * (1 - smoothstep(PHASE1_END - 0.9, PHASE1_END + 0.2, elapsed));
      const frontierY = clamp((elapsed / (PHASE1_END - 0.25)) * SRC_H, 0, SRC_H);
      for (let k = 0; k < INTRO_PARTICLES; k++) {
        const p = introP[k];
        const py = ((p.y + elapsed * p.speed) % (SRC_H + 140)) - 70;
        // Keep falling particles gently ahead of / around the descending assembly frontier
        const distAhead = py - frontierY;
        if (distAhead > 110 || py < -30) continue;
        const localFade = dustFade * (1 - smoothstep(15, 110, distAhead));
        const lum = p.lum * localFade;
        if (lum < 22) continue;

        const px = p.x + Math.sin(elapsed * p.swayFreq + p.phase) * p.swayAmp;
        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        pushDraw(p.colorIdx, lum / 150, p.glyphIdx, sx, sy);
      }
    }

    // -----------------------------------------------------------------------
    // STRAY DRIFTING HAIR ASCII PARTICLES (detach gently & return naturally)
    // -----------------------------------------------------------------------
    if (elapsed > 3.2 && strayParticles.length > 0) {
      const strayRamp = smoothstep(3.2, 6.2, elapsed);
      for (let k = 0; k < strayParticles.length; k++) {
        const sp = strayParticles[k];
        const hi = sp.homeIdx;
        if (elapsed < lockTime[hi]) continue;

        const cycle = ((elapsed + sp.phase) % sp.period) / sp.period; // 0..1
        // Active drift loop occupies 0..0.68 of cycle, then rests back in hair
        if (cycle > 0.68) continue;
        const p = cycle / 0.68;
        // Smooth out-and-back excursion: sin(pi * p) peaks smoothly then returns to home strand
        const arc = Math.sin(p * Math.PI);
        const arcSmooth = arc * arc;

        const px = baseX[hi] + sp.driftX * arcSmooth * wind.gust
          + Math.sin(p * Math.PI * 2 * sp.curlFreq + sp.phase) * 5.5 * arc;
        const py = baseY[hi] + sp.driftY * arcSmooth
          + Math.cos(p * Math.PI * 2 + sp.phase) * 4.5 * arc;

        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const lum = (92 + 78 * arc) * strayRamp;
        if (lum < 22) continue;

        pushDraw(baseColor[hi], lum / 120, sp.glyphIdx, sx, sy);
      }
    }

    // =======================================================================
    // RENDER PASS 1: PURE #000000 BACKGROUND + CRISP RETINA COLORED ASCII
    // =======================================================================
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, vw, vh);

    // Font size scales dynamically with camera zoom; boost weight & size slightly on compact mobile screens
    const fontScaleMult = compactMode ? 1.28 : 1.18;
    const fontWeight = compactMode ? '700' : '600';
    const fontSize = Math.max(2.4, CELL_H * scale * fontScaleMult);
    ctx.font = `${fontWeight} ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let b = 0; b < TOTAL_BUCKETS; b++) {
      let node = bucketHead[b];
      if (node === -1) continue;
      ctx.fillStyle = PALETTE[b];
      while (node !== -1) {
        ctx.fillText(RAMP[drawChar[node]], drawX[node], drawY[node]);
        node = drawNext[node];
      }
    }

    // Render subtle ambient sparkles & post-zoom falling ASCII "Happy Birthday! BANGARAMMM"
    renderAmbientSparkles(ctx, elapsed, vw, vh);
    const bdayGlow = birthdayTextSystem.render(ctx, elapsed, dt, cursor, vw, vh);

    // =======================================================================
    // RENDER PASS 2: SUBTLE COLOR-MATCHED BLOOM ON BRIGHTEST HIGHLIGHTS & EYES
    // =======================================================================
    if (glowCnt > 0 || (bdayGlow && bdayGlow.gCnt > 0)) {
      const gw = glowCanvas.width;
      const gh = glowCanvas.height;
      const gsx = gw / vw;
      const gsy = gh / vh;

      glowCtx.clearRect(0, 0, gw, gh);
      const gFontSize = Math.max(2.0, fontSize * gsy * 1.16);
      glowCtx.font = `600 ${gFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
      glowCtx.textAlign = 'center';
      glowCtx.textBaseline = 'middle';

      for (let c = 0; c < NUM_COLORS; c++) {
        let node = glowHead[c];
        if (node === -1) continue;
        glowCtx.fillStyle = GLOW_PALETTE[c];
        while (node !== -1) {
          glowCtx.fillText(RAMP[glowChar[node]], glowX[node] * gsx, glowY[node] * gsy);
          node = glowNext[node];
        }
      }

      if (bdayGlow && bdayGlow.gCnt > 0) {
        const bgFont = Math.max(2.0, bdayGlow.tFontSize * gsy * 1.16);
        glowCtx.font = `600 ${bgFont.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
        glowCtx.fillStyle = 'rgba(246, 214, 198, 0.80)';
        for (let j = 0; j < bdayGlow.gCnt; j++) {
          glowCtx.fillText(RAMP[bdayGlow.gCh[j]], bdayGlow.gX[j] * gsx, bdayGlow.gY[j] * gsy);
        }
      }

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      // Richer warm color bloom on compact mobile screens; crisp dial-back during desktop zoom
      ctx.globalAlpha = compactMode
        ? (0.34 - 0.10 * camera.zoomProgress)
        : (0.24 - 0.14 * camera.zoomProgress);
      if ('filter' in ctx) {
        ctx.filter = 'blur(3.0px)';
      }
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.restore();
    }

    requestAnimationFrame(renderFrame);
  }

  // Audio + Replay HUD Integration (music starts right when zoom completes at 10.4s)
  const audio = window.PORTRAIT_AUDIO;
  const audioHud = document.getElementById('audio-hud');
  const btnSound = document.getElementById('btn-sound');
  const btnBgm = document.getElementById('btn-bgm');
  const bgmFile = document.getElementById('bgm-file');
  const bgmLabel = document.getElementById('bgm-label');
  const btnReplay = document.getElementById('btn-replay');
  const soundLabel = document.getElementById('sound-label');

  function refreshHud() {
    if (!audio) {
      if (audioHud) audioHud.classList.add('hidden');
      return;
    }
    const st = audio.getState();
    if (audioHud) {
      audioHud.classList.toggle('muted', st.muted || !st.playing);
      audioHud.classList.toggle('needs-gesture', Boolean(st.autoplayBlocked));
    }
    if (soundLabel) {
      soundLabel.textContent = st.autoplayBlocked ? 'Play Music' : (st.muted ? 'Muted' : 'Sound On');
    }
    if (bgmLabel && st.customTrack) {
      bgmLabel.textContent = st.customTrack.length > 14 ? st.customTrack.slice(0, 12) + '..' : st.customTrack;
    }
  }

  function replayAll(withAudio, keepPrimed) {
    manualElapsed = null;
    startTime = performance.now();
    lastTime = startTime;
    ripples.length = 0;
    curOffX.fill(0);
    curOffY.fill(0);
    curVelX.fill(0);
    curVelY.fill(0);
    eyeSystem.blink = 0;
    eyeSystem.blinkState = 'idle';
    eyeSystem.nextBlinkIn = 6.25;
    eyeSystem.doubleBlinkPending = false;
    if (audio && withAudio !== false) {
      audio.restart(Boolean(keepPrimed));
    }
    refreshHud();
  }

  function primeAudioOnGesture() {
    if (!audio || manualElapsed !== null) return;
    const elapsedNow = (performance.now() - startTime) * 0.001;
    audio.unlockOnGesture(elapsedNow);
    refreshHud();
  }

  window.addEventListener('pointerdown', (e) => {
    if (e.target && e.target.closest && e.target.closest('#audio-hud')) return;
    primeAudioOnGesture();
  }, { passive: true });
  window.addEventListener('touchstart', (e) => {
    if (e.target && e.target.closest && e.target.closest('#audio-hud')) return;
    primeAudioOnGesture();
  }, { passive: true });
  window.addEventListener('keydown', primeAudioOnGesture, { passive: true });

  if (btnSound) {
    btnSound.addEventListener('click', () => {
      if (!audio) return;
      const st = audio.getState();
      if (st.autoplayBlocked || (!st.playing && !st.primed && !st.muted)) {
        audio.setMuted(false);
        const elapsedNow = manualElapsed !== null ? manualElapsed : (performance.now() - startTime) * 0.001;
        audio.unlockOnGesture(elapsedNow);
      } else {
        audio.setMuted(!st.muted);
      }
      refreshHud();
    });
  }

  if (btnBgm && bgmFile) {
    btnBgm.addEventListener('click', () => bgmFile.click());
    bgmFile.addEventListener('change', () => {
      const file = bgmFile.files && bgmFile.files[0];
      if (!file || !audio) return;
      const elapsedNow = manualElapsed !== null ? manualElapsed : (performance.now() - startTime) * 0.001;
      audio.loadCustomFile(file, elapsedNow);
      refreshHud();
    });
  }

  if (btnReplay) {
    btnReplay.addEventListener('click', () => {
      replayAll(true, true);
    });
  }

  // Non-intrusive inspection hook (invisible to users, useful for automated frame verification)
  window.__WALLPAPER__ = {
    setElapsed(t) { manualElapsed = t; },
    clearElapsed() { manualElapsed = null; startTime = performance.now(); },
    setBlink(b) { eyeSystem.forcedBlink = b; },
    setCursor(x, y) { cursor.onMove(x, y); },
    clearCursor() { cursor.onLeave(); },
    replay() { replayAll(true); },
    toggleAudio() {
      if (!audio) return null;
      return audio.setMuted(!audio.getState().muted);
    },
    getAudioState() {
      return audio ? audio.getState() : null;
    },
    getStats() {
      return {
        cells: N,
        scale: camera.scale,
        zoomProgress: camera.zoomProgress,
        blink: eyeSystem.blink,
        gazeX: eyeSystem.gazeX,
        gazeY: eyeSystem.gazeY,
        audio: audio ? audio.getState() : null,
      };
    }
  };

  // Optional URL query inspection overrides (inactive during normal wallpaper viewing)
  const params = new URLSearchParams(window.location.search);
  if (params.has('_t')) {
    manualElapsed = parseFloat(params.get('_t')) || 0;
  }
  if (params.has('_blink')) {
    eyeSystem.forcedBlink = clamp(parseFloat(params.get('_blink')) || 0, 0, 1);
  }
  if (params.has('_cx') && params.has('_cy')) {
    const cx = parseFloat(params.get('_cx')) * window.innerWidth;
    const cy = parseFloat(params.get('_cy')) * window.innerHeight;
    cursor.onMove(cx, cy);
  }

  setInterval(refreshHud, 400);
  refreshHud();

  requestAnimationFrame(renderFrame);
})();
