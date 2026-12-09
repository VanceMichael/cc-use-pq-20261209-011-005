import type { TrackSlice } from '../capture/inventory.js';
import { canonical, DeskError, integer, sha, type Span } from '../value.js';
import type { SignalLimits, Sound } from './program.js';

export interface Signal {
  frames: number;
  peak: number;
  peakAt: number;
  rms: number;
  clipped: number;
  leadingQuiet: number;
  trailingQuiet: number;
  lastClipped: number | null;
}

export interface SignalWindow extends Span {
  signal: Signal;
}

export interface DistortionWindow extends Span {
  clipped: number;
}

export interface LevelFactor extends Span {
  factor: number;
}

export interface LevelPlan {
  id: string;
  cue: string;
  limits: SignalLimits;
  width: number;
  factors: LevelFactor[];
}

export const PLAN_WINDOW = 8000;
const FACTOR_SCALE = 256;
const QUIET = 64;
const CLIP_EDGE = 32760;

export function measure(samples: Int16Array, start: number): Signal {
  if (samples.length === 0) throw new DeskError('input', 'cannot measure an empty interval');
  let peak = 0;
  let peakAt = start;
  let energy = 0;
  let clipped = 0;
  let lastClipped: number | null = null;
  let leadingQuiet = 0;
  let trailingQuiet = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    const magnitude = Math.abs(sample);
    energy += sample * sample;
    if (magnitude > peak) {
      peak = magnitude;
      peakAt = start + i;
    }
    if (magnitude >= CLIP_EDGE) {
      clipped++;
      lastClipped = start + i;
    }
    if (magnitude <= QUIET) {
      if (leadingQuiet === i) leadingQuiet++;
      trailingQuiet++;
    } else {
      trailingQuiet = 0;
    }
  }
  return {
    frames: samples.length,
    peak,
    peakAt,
    rms: Math.round(Math.sqrt(energy / samples.length)),
    clipped,
    lastClipped,
    leadingQuiet,
    trailingQuiet,
  };
}

export function segmentSignals(samples: Int16Array, start: number, width: number): SignalWindow[] {
  integer(width, 'meter window', 80, 8000);
  const entries: SignalWindow[] = [];
  for (let at = 0; at < samples.length; at += width) {
    const end = Math.min(at + width, samples.length);
    entries.push({
      start: start + at,
      end: start + end,
      signal: measure(samples.subarray(at, end), start + at),
    });
  }
  return entries;
}

function windowEdges(start: number, end: number, width: number): Span[] {
  const edges: Span[] = [];
  const first = Math.floor(start / width) * width;
  for (let left = first; left < end; left += width) {
    const right = left + width;
    if (right > start) edges.push({start: Math.max(left, start), end: Math.min(right, end)});
  }
  return edges;
}

export function planWindows(start: number, end: number): Span[] {
  return windowEdges(start, end, PLAN_WINDOW);
}

function sliceWindow(samples: Int16Array, base: number, window: Span): Int16Array {
  return samples.subarray(window.start - base, window.end - base);
}

function peakOf(samples: Int16Array): number {
  let peak = 0;
  for (const sample of samples) {
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}

/**
 * Level arrangement for one fixed edition. The plan covers the whole cue
 * window in whole 8 kHz-aligned factor windows, using the captured take, so
 * it is a property of the edition rather than of any individual request.
 * Any request covering the same frames therefore applies the same fixed
 * point attenuation: split and continuous deliveries are sample-identical
 * and never clip when concatenated, while peaks in neighbouring windows can
 * change the arrangement recorded for this edition.
 */
export function buildLevelPlan(
  cueId: string,
  cueWindow: Span,
  limits: SignalLimits,
  sound: Sound,
  mic: TrackSlice,
  bed?: TrackSlice,
): LevelPlan {
  const factors: LevelFactor[] = [];
  const first = Math.floor(cueWindow.start / PLAN_WINDOW) * PLAN_WINDOW;
  for (let left = first; left < cueWindow.end; left += PLAN_WINDOW) {
    const right = left + PLAN_WINDOW;
    const start = Math.max(left, cueWindow.start);
    const end = Math.min(right, cueWindow.end);
    const covered = start >= mic.start && end <= mic.end &&
      (!bed || (start >= bed.start && end <= bed.end));
    if (!covered) {
      factors.push({start, end, factor: FACTOR_SCALE});
      continue;
    }
    const micPeak = peakOf(sliceWindow(mic.samples, mic.start, {start, end}));
    let rawPeak = micPeak;
    if (sound !== 'mic' && bed) {
      const bedPeak = peakOf(sliceWindow(bed.samples, bed.start, {start, end}));
      rawPeak = sound === 'bed' ? bedPeak : micPeak + bedPeak;
    }
    const factor = rawPeak > limits.maxPeak
      ? Math.max(1, Math.floor((limits.maxPeak * FACTOR_SCALE) / rawPeak))
      : FACTOR_SCALE;
    factors.push({start, end, factor});
  }
  const plan: Omit<LevelPlan, 'id'> = {cue: cueId, limits, width: PLAN_WINDOW, factors};
  return {...plan, id: planId(plan)};
}

export function planId(plan: Omit<LevelPlan, 'id'>): string {
  return sha(canonical({
    cue: plan.cue, width: plan.width, scale: FACTOR_SCALE,
    limits: plan.limits, factors: plan.factors,
  }));
}

export function factorAt(plan: LevelPlan, frame: number): number {
  const factor = plan.factors.find(item => frame >= item.start && frame < item.end)?.factor;
  if (!factor) throw new DeskError('coverage', 'level plan does not cover the requested frame');
  return factor;
}

function scale(sample: number, factor: number): number {
  return Math.trunc(sample * factor / FACTOR_SCALE);
}

export interface Preview {
  samples: Int16Array;
  mixSaturations: number;
  levelPlan: LevelPlan;
}

export function makePreview(sound: Sound, mic: TrackSlice, bed: TrackSlice | undefined, plan: LevelPlan): Preview {
  const samples = new Int16Array(mic.samples.length);
  let mixSaturations = 0;
  for (let i = 0; i < samples.length; i++) {
    const factor = factorAt(plan, mic.start + i);
    const micValue = scale(mic.samples[i]!, factor);
    if (sound === 'mic') {
      samples[i] = micValue;
      continue;
    }
    if (!bed) throw new DeskError('coverage', 'backing track is missing');
    if (mic.start !== bed.start || mic.end !== bed.end || mic.samples.length !== bed.samples.length) {
      throw new DeskError('coverage', 'tracks cover different frame windows');
    }
    const bedValue = scale(bed.samples[i]!, factor);
    if (sound === 'bed') {
      samples[i] = bedValue;
      continue;
    }
    const sum = micValue + bedValue;
    if (sum < -32768 || sum > 32767) mixSaturations++;
    samples[i] = Math.min(32767, Math.max(-32768, sum));
  }
  return {samples, mixSaturations, levelPlan: plan};
}

export function distortionWindows(slice: TrackSlice, width = PLAN_WINDOW): DistortionWindow[] {
  const result: DistortionWindow[] = [];
  for (const window of windowEdges(slice.start, slice.end, width)) {
    const clipped = measure(sliceWindow(slice.samples, slice.start, window), window.start).clipped;
    if (clipped > 0) result.push({...window, clipped});
  }
  return result;
}

export function quietWindows(
  samples: Int16Array,
  start: number,
  minRms: number,
  width = PLAN_WINDOW,
): Span[] {
  const result: Span[] = [];
  for (const window of windowEdges(start, start + samples.length, width)) {
    const signal = measure(sliceWindow(samples, start, window), window.start);
    if (signal.rms < minRms) result.push({...window});
  }
  return result;
}

export function peakWindows(
  samples: Int16Array,
  start: number,
  maxPeak: number,
  width = PLAN_WINDOW,
): Span[] {
  const result: Span[] = [];
  for (const window of windowEdges(start, start + samples.length, width)) {
    const signal = measure(sliceWindow(samples, start, window), window.start);
    if (signal.peak > maxPeak) result.push({...window});
  }
  return result;
}

export function signalIssues(
  mic: Signal,
  bed: Signal | undefined,
  output: Signal,
  limits: SignalLimits,
  mixSaturations: number,
  windows: {
    outputQuiet: Span[];
    outputPeaks: Span[];
    micDistortion: DistortionWindow[];
    bedDistortion: DistortionWindow[];
  },
): string[] {
  const issues: string[] = [];
  if (mic.rms < limits.minRms) issues.push('microphone-too-quiet');
  if (mic.peak > limits.maxPeak) issues.push('microphone-peak');
  if (mic.clipped > limits.maxClipped) issues.push('microphone-clipped');
  if (bed && bed.peak > limits.maxPeak) issues.push('backing-peak');
  if (bed && bed.clipped > limits.maxClipped) issues.push('backing-clipped');
  if (output.peak > limits.maxPeak) issues.push('output-peak');
  if (output.clipped > limits.maxClipped || mixSaturations > limits.maxClipped) {
    issues.push('output-clipped');
  }
  if (windows.outputQuiet.length) issues.push('output-quiet-window');
  if (windows.outputPeaks.length) issues.push('output-peak-window');
  if (windows.micDistortion.some(item => item.clipped > limits.maxClipped)) {
    issues.push('microphone-distortion-window');
  }
  if (windows.bedDistortion.some(item => item.clipped > limits.maxClipped)) {
    issues.push('backing-distortion-window');
  }
  return issues;
}

export function compareSignals(a: Signal, b: Signal): {
  frames: number; peak: number; rms: number; clipped: number;
} {
  return {
    frames: b.frames - a.frames,
    peak: b.peak - a.peak,
    rms: b.rms - a.rms,
    clipped: b.clipped - a.clipped,
  };
}
