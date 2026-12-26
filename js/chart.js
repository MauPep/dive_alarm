/**
 * chart.js - High-Performance Canvas Dive Profile Visualizer
 * Inverted depth axis (surface at top, deep at bottom) + water temperature overlay
 * Interactive crosshair cursor with 1-second rolling average vertical speed (m/s)
 * Automatic freedive phase segmentation (Descent, Hang, Ascent times and speeds)
 */

export class DiveChart {
  constructor(canvas, onHoverCallback) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHoverCallback = onHoverCallback;
    this.diveData = null;
    this.cursorSample = null;
    this.cursorSpeed = 0;
    this.cursorX = null;
    this.cursorY = null;
    this.isPointerDown = false;
    this.padding = { top: 30, bottom: 40, left: 50, right: 50 };

    this.init();
  }

  init() {
    this.resize();
    window.addEventListener('resize', () => this.resize());

    // Pointer events support mouse, touch, and pen uniformly
    this.canvas.addEventListener('pointerdown', (e) => {
      this.isPointerDown = true;
      this.handlePointer(e);
    });

    this.canvas.addEventListener('pointermove', (e) => {
      this.handlePointer(e);
    });

    this.canvas.addEventListener('pointerup', () => {
      this.isPointerDown = false;
    });

    this.canvas.addEventListener('pointerleave', () => {
      this.isPointerDown = false;
      this.cursorSample = null;
      this.cursorX = null;
      this.render();
      if (this.onHoverCallback) {
        this.onHoverCallback(null);
      }
    });

    this.canvas.addEventListener('pointercancel', () => {
      this.isPointerDown = false;
      this.cursorSample = null;
      this.cursorX = null;
      this.render();
      if (this.onHoverCallback) {
        this.onHoverCallback(null);
      }
    });
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this.render();
  }

  setData(diveData) {
    this.diveData = diveData;
    this.cursorSample = null;
    this.cursorX = null;
    this.render();
    if (this.onHoverCallback) {
      this.onHoverCallback(null);
    }
  }

  handlePointer(e) {
    if (!this.diveData || !this.diveData.samples || this.diveData.samples.length === 0) return;

    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const clientX = (e.clientX - rect.left) * dpr;
    const clientY = (e.clientY - rect.top) * dpr;

    const samples = this.diveData.samples;
    const maxTime = samples[samples.length - 1].msOffset;
    const padLeft = this.padding.left * dpr;
    const padRight = this.padding.right * dpr;
    const plotW = this.canvas.width - padLeft - padRight;

    if (clientX < padLeft || clientX > this.canvas.width - padRight) {
      return;
    }

    // Map X pixel coordinate to target milliseconds
    const ratio = (clientX - padLeft) / plotW;
    const targetMs = ratio * maxTime;

    // Binary search for nearest sample index
    let low = 0, high = samples.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (samples[mid].msOffset < targetMs) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    let nearestIdx = low >= samples.length ? samples.length - 1 : low;
    if (nearestIdx > 0 && Math.abs(samples[nearestIdx - 1].msOffset - targetMs) < Math.abs(samples[nearestIdx].msOffset - targetMs)) {
      nearestIdx--;
    }

    const curSample = samples[nearestIdx];
    this.cursorSample = curSample;
    this.cursorX = clientX;
    this.cursorY = clientY;

    // Compute vertical speed averaged over a 1-second window around this sample (±500 ms)
    this.cursorSpeed = this.calculateVerticalSpeed(nearestIdx, 1000);

    this.render();

    if (this.onHoverCallback) {
      this.onHoverCallback({
        msOffset: curSample.msOffset,
        depthM: curSample.depthM,
        tempC: curSample.tempC,
        speedMs: this.cursorSpeed
      });
    }
  }

  /**
   * Calculates vertical speed (m/s) over a window of windowMs (default 1000 ms)
   * centered on nearestIdx.
   * Positive = descending (depth increasing), Negative = ascending (depth decreasing).
   */
  calculateVerticalSpeed(idx, windowMs = 1000) {
    const samples = this.diveData.samples;
    const centerTime = samples[idx].msOffset;
    const halfWin = windowMs / 2;

    const tStart = centerTime - halfWin;
    const tEnd = centerTime + halfWin;

    let idxStart = idx;
    while (idxStart > 0 && samples[idxStart].msOffset > tStart) {
      idxStart--;
    }

    let idxEnd = idx;
    while (idxEnd < samples.length - 1 && samples[idxEnd].msOffset < tEnd) {
      idxEnd++;
    }

    const dt = (samples[idxEnd].msOffset - samples[idxStart].msOffset) / 1000.0;
    if (dt <= 0.05) return 0.0;

    const dDepth = samples[idxEnd].depthM - samples[idxStart].depthM;
    return dDepth / dt;
  }

  /**
   * Computes freediving segment metrics:
   * - Descent Time (s)
   * - Hang / Bottom Time (s)
   * - Ascent Time (s)
   * - Avg Descent Speed (m/s)
   * - Avg Ascent Speed (m/s)
   */
  getDiveStats() {
    if (!this.diveData || !this.diveData.samples || this.diveData.samples.length < 5) {
      return null;
    }

    const samples = this.diveData.samples;
    const maxDepth = Math.max(...samples.map((s) => s.depthM));
    if (maxDepth <= 0.5) return null;

    // Find deepest sample
    let maxIdx = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].depthM === maxDepth) {
        maxIdx = i;
        break;
      }
    }

    // Descent phase ends when reaching within 92% of max depth
    const thresholdDepth = maxDepth * 0.92;
    let descentEndIdx = maxIdx;
    for (let i = 0; i <= maxIdx; i++) {
      if (samples[i].depthM >= thresholdDepth) {
        descentEndIdx = i;
        break;
      }
    }

    // Ascent phase starts at the last point within 92% of max depth
    let ascentStartIdx = maxIdx;
    for (let i = samples.length - 1; i >= maxIdx; i--) {
      if (samples[i].depthM >= thresholdDepth) {
        ascentStartIdx = i;
        break;
      }
    }

    if (ascentStartIdx < descentEndIdx) {
      ascentStartIdx = descentEndIdx = maxIdx;
    }

    const descentTimeSec = samples[descentEndIdx].msOffset / 1000.0;
    const hangTimeSec = (samples[ascentStartIdx].msOffset - samples[descentEndIdx].msOffset) / 1000.0;
    const ascentTimeSec = (samples[samples.length - 1].msOffset - samples[ascentStartIdx].msOffset) / 1000.0;

    const avgDescentSpeed = descentTimeSec > 0.5 ? (samples[descentEndIdx].depthM / descentTimeSec) : 0;
    const avgAscentSpeed = ascentTimeSec > 0.5 ? (samples[ascentStartIdx].depthM / ascentTimeSec) : 0;

    return {
      maxDepthM: maxDepth,
      totalDurationSec: samples[samples.length - 1].msOffset / 1000.0,
      descentTimeSec: descentTimeSec,
      hangTimeSec: Math.max(0, hangTimeSec),
      ascentTimeSec: descentTimeSec > 0 ? ascentTimeSec : 0,
      avgDescentSpeedMs: avgDescentSpeed,
      avgAscentSpeedMs: avgAscentSpeed
    };
  }

  render() {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const dpr = window.devicePixelRatio || 1;

    ctx.clearRect(0, 0, w, h);

    if (!this.diveData || !this.diveData.samples || this.diveData.samples.length === 0) {
      ctx.fillStyle = '#64748b';
      ctx.font = `${14 * dpr}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('Select or sync a dive to view profile', w / 2, h / 2);
      return;
    }

    const samples = this.diveData.samples;
    const padding = {
      top: this.padding.top * dpr,
      bottom: this.padding.bottom * dpr,
      left: this.padding.left * dpr,
      right: this.padding.right * dpr
    };

    const plotW = w - padding.left - padding.right;
    const plotH = h - padding.top - padding.bottom;

    const maxTime = samples[samples.length - 1].msOffset;
    let maxDepth = Math.max(...samples.map((s) => s.depthM));
    if (maxDepth < 5) maxDepth = 5;
    maxDepth = Math.ceil(maxDepth / 5) * 5;

    const temps = samples.map((s) => s.tempC);
    const minTemp = Math.floor(Math.min(...temps));
    const maxTemp = Math.ceil(Math.max(...temps));

    const xMap = (ms) => padding.left + (ms / maxTime) * plotW;
    const yDepthMap = (depth) => padding.top + (depth / maxDepth) * plotH;
    const yTempMap = (t) => {
      const range = maxTemp - minTemp || 1;
      return padding.top + plotH - ((t - minTemp) / range) * plotH;
    };

    // Grid & Axes
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1 * dpr;
    ctx.font = `${10 * dpr}px sans-serif`;
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'right';

    const depthStep = maxDepth > 30 ? 10 : 5;
    for (let d = 0; d <= maxDepth; d += depthStep) {
      const y = yDepthMap(d);
      ctx.beginPath();
      ctx.moveTo(padding.left, y);
      ctx.lineTo(w - padding.right, y);
      ctx.stroke();
      ctx.fillText(`${d}m`, padding.left - 8 * dpr, y + 4 * dpr);
    }

    ctx.textAlign = 'center';
    const timeStepSec = maxTime > 120000 ? 60 : 30;
    for (let s = 0; s * 1000 <= maxTime; s += timeStepSec) {
      const x = xMap(s * 1000);
      ctx.beginPath();
      ctx.moveTo(x, padding.top);
      ctx.lineTo(x, h - padding.bottom);
      ctx.stroke();
      ctx.fillText(`${s}s`, x, h - padding.bottom + 18 * dpr);
    }

    // Fill under depth curve
    const grad = ctx.createLinearGradient(0, padding.top, 0, h - padding.bottom);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.35)');
    grad.addColorStop(1, 'rgba(2, 132, 199, 0.04)');

    ctx.beginPath();
    ctx.moveTo(xMap(samples[0].msOffset), padding.top);
    for (const s of samples) {
      ctx.lineTo(xMap(s.msOffset), yDepthMap(s.depthM));
    }
    ctx.lineTo(xMap(samples[samples.length - 1].msOffset), padding.top);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Depth Line
    ctx.beginPath();
    ctx.moveTo(xMap(samples[0].msOffset), yDepthMap(samples[0].depthM));
    for (let i = 1; i < samples.length; i++) {
      ctx.lineTo(xMap(samples[i].msOffset), yDepthMap(samples[i].depthM));
    }
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.5 * dpr;
    ctx.stroke();

    // Temperature Line
    ctx.save();
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    ctx.beginPath();
    ctx.moveTo(xMap(samples[0].msOffset), yTempMap(samples[0].tempC));
    for (let i = 1; i < samples.length; i++) {
      ctx.lineTo(xMap(samples[i].msOffset), yTempMap(samples[i].tempC));
    }
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5 * dpr;
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = '#f59e0b';
    ctx.textAlign = 'left';
    ctx.fillText(`${maxTemp.toFixed(1)}°C`, w - padding.right + 8 * dpr, padding.top + 10);
    ctx.fillText(`${minTemp.toFixed(1)}°C`, w - padding.right + 8 * dpr, h - padding.bottom);

    // Render interactive cursor crosshair & points
    if (this.cursorSample) {
      const cx = xMap(this.cursorSample.msOffset);
      const cyDepth = yDepthMap(this.cursorSample.depthM);
      const cyTemp = yTempMap(this.cursorSample.tempC);

      // Vertical guide line
      ctx.save();
      ctx.setLineDash([2 * dpr, 2 * dpr]);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1 * dpr;
      ctx.beginPath();
      ctx.moveTo(cx, padding.top);
      ctx.lineTo(cx, h - padding.bottom);
      ctx.stroke();
      ctx.restore();

      // Highlight Depth Dot
      ctx.beginPath();
      ctx.arc(cx, cyDepth, 6 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.shadowColor = '#38bdf8';
      ctx.shadowBlur = 10 * dpr;
      ctx.fill();
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Highlight Temp Dot
      ctx.beginPath();
      ctx.arc(cx, cyTemp, 4 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#f59e0b';
      ctx.fill();
    }
  }
}
