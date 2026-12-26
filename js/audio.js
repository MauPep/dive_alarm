/**
 * audio.js - Web Audio API 3.6 kHz Acoustic Simulator
 * Plays resonant 3.6 kHz pure tones matching firmware acoustic buzzer patterns
 */

let audioCtx = null;

function getAudioContext() {
  if (!audioCtx) {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContext();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
  return audioCtx;
}

export function play3600HzPattern(patternId) {
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = 'sine';
  osc.frequency.setValueAtTime(3600, now); // 3.6 kHz resonant frequency
  gain.gain.setValueAtTime(0, now);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);

  const steps = [];

  switch (parseInt(patternId, 10)) {
    case 1: // Single short
      steps.push({ dur: 0.150, on: true });
      break;
    case 2: // Double short
      steps.push({ dur: 0.120, on: true });
      steps.push({ dur: 0.080, on: false });
      steps.push({ dur: 0.120, on: true });
      break;
    case 3: // Triple short
      steps.push({ dur: 0.100, on: true });
      steps.push({ dur: 0.060, on: false });
      steps.push({ dur: 0.100, on: true });
      steps.push({ dur: 0.060, on: false });
      steps.push({ dur: 0.100, on: true });
      break;
    case 4: // Long warning
      steps.push({ dur: 0.600, on: true });
      break;
    case 5: // Rapid pulse
      for (let i = 0; i < 4; i++) {
        steps.push({ dur: 0.060, on: true });
        steps.push({ dur: 0.040, on: false });
      }
      break;
    default:
      osc.stop(now);
      return;
  }

  let t = now;
  for (const s of steps) {
    if (s.on) {
      gain.gain.setValueAtTime(0.4, t);
      gain.gain.setValueAtTime(0.4, t + s.dur - 0.005);
      gain.gain.linearRampToValueAtTime(0, t + s.dur);
    } else {
      gain.gain.setValueAtTime(0, t);
    }
    t += s.dur;
  }

  osc.stop(t + 0.05);
}
