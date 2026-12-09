import { decisionId, type Desk, type Decision, type Evidence } from '../stage/desk.js';
import {
  factorAt, measure, planId, type LevelPlan, type Signal,
} from '../stage/meter.js';
import { readRequest, type ClipRequest, type SignalLimits } from '../stage/program.js';
import {
  canonical, DeskError, fields, hex, integer, json, key, list, MAX_CLIP, record, sha, span,
} from '../value.js';
import { fromWave, MAX_WAVE_BYTES, toWave } from './wave.js';

export const MAX_RECEIPT_BYTES = 1024 * 1024;
const FACTOR_SCALE = 256;

export interface Receipt {
  version: 2;
  uid: string;
  program: string;
  rights: string;
  request: ClipRequest;
  verdict: string;
  take: {id: string; device: string; revision: number; capture: string};
  evidence: Evidence[];
  output: Signal;
  levelPlan: LevelPlan;
  permissions: string[];
  waveform: {bytes: number; hash: string};
}

export interface Package {
  receipt: Receipt;
  wav: Buffer;
}

function signal(raw: unknown): Signal {
  const value = record(raw, 'signal');
  fields(value, ['frames','peak','peakAt','rms','clipped','lastClipped','leadingQuiet','trailingQuiet'], 'signal');
  const frames = integer(value.frames, 'signal frames', 1, MAX_CLIP);
  const peak = integer(value.peak, 'peak', 0, 32768);
  const clipped = integer(value.clipped, 'clipped frames', 0, frames);
  const lastClipped = value.lastClipped === null ? null : integer(value.lastClipped, 'last clipped', 0, 959999);
  if ((lastClipped === null) !== (clipped === 0)) throw new DeskError('receipt', 'inconsistent clipping summary');
  return {
    frames,
    peak,
    peakAt: integer(value.peakAt, 'peak frame', 0, 959999),
    rms: integer(value.rms, 'rms', 0, peak),
    clipped,
    lastClipped,
    leadingQuiet: integer(value.leadingQuiet, 'leading quiet frames', 0, frames),
    trailingQuiet: integer(value.trailingQuiet, 'trailing quiet frames', 0, frames),
  };
}

function signalLimits(raw: unknown): SignalLimits {
  const value = record(raw, 'signal limits');
  fields(value, ['minRms', 'maxPeak', 'maxClipped'], 'signal limits');
  const maxPeak = integer(value.maxPeak, 'maximum peak', 1, 32768);
  return {
    minRms: integer(value.minRms, 'minimum RMS', 0, maxPeak),
    maxPeak,
    maxClipped: integer(value.maxClipped, 'maximum clipped frames', 0, MAX_CLIP),
  };
}

function levelPlan(raw: unknown): LevelPlan {
  const value = record(raw, 'level plan');
  fields(value, ['id', 'cue', 'limits', 'width', 'factors'], 'level plan');
  const width = integer(value.width, 'level plan window', 80, 8000);
  const factors = list(value.factors, 'level factors', 1, MAX_CLIP).map(rawFactor => {
    const item = record(rawFactor, 'level factor');
    fields(item, ['start', 'end', 'factor'], 'level factor');
    const window = span({start: item.start, end: item.end}, 'level factor window');
    return {...window, factor: integer(item.factor, 'level factor', 1, FACTOR_SCALE)};
  });
  const plan: Omit<LevelPlan, 'id'> = {
    cue: key(value.cue, 'level plan cue'),
    limits: signalLimits(value.limits),
    width,
    factors,
  };
  const id = hex(value.id, 'level plan id');
  if (id !== planId(plan)) throw new DeskError('receipt', 'level plan digest mismatch');
  return {...plan, id};
}

function evidence(raw: unknown): Evidence {
  const value = record(raw, 'track evidence');
  fields(value, ['track', 'signal', 'distortion', 'proofs'], 'track evidence');
  if (value.track !== 'mic' && value.track !== 'bed') throw new DeskError('receipt', 'unknown evidence track');
  return {
    track: value.track,
    signal: signal(value.signal),
    distortion: list(value.distortion, 'distortion windows', 0, MAX_CLIP).map(rawWindow => {
      const item = record(rawWindow, 'distortion window');
      fields(item, ['start', 'end', 'clipped'], 'distortion window');
      const window = span({start: item.start, end: item.end}, 'distortion window');
      return {...window, clipped: integer(item.clipped, 'distortion clip count', 1, MAX_CLIP)};
    }),
    proofs: list(value.proofs, 'block proofs', 1, 4096).map(rawProof => {
      const p = record(rawProof, 'block proof');
      fields(p, ['start', 'end', 'capture', 'block', 'ordinal'], 'block proof');
      return {
        ...span({start:p.start, end:p.end}, 'proof interval'),
        capture: hex(p.capture, 'proof capture'),
        block: hex(p.block, 'sample block'),
        ordinal: integer(p.ordinal, 'block ordinal', 0, 4095),
      };
    }),
  };
}

function payload(decision: Decision, wav: Buffer): Omit<Receipt, 'uid'> {
  if (!decision.accepted || !decision.capture || !decision.output || !decision.levelPlan) {
    throw new DeskError('receipt', 'a clip may only be delivered with an accepted decision');
  }
  return {
    version: 2,
    program: decision.program,
    rights: decision.rights,
    request: decision.request,
    verdict: decisionId(decision),
    take: {id: decision.take, device: decision.device, revision: decision.revision, capture: decision.capture},
    evidence: decision.evidence,
    output: decision.output,
    levelPlan: decision.levelPlan,
    permissions: decision.use.allowances,
    waveform: {bytes: wav.length, hash: sha(wav)},
  };
}

export function issue(desk: Desk, request: unknown): Package | {denied: Decision} {
  const {decision, samples} = desk.assess(request);
  if (!samples) return {denied: decision};
  const wav = toWave(samples);
  const body = payload(decision, wav);
  const receipt = {...body, uid: sha(canonical(body))};
  if (Buffer.byteLength(canonical(receipt)) > MAX_RECEIPT_BYTES) {
    throw new DeskError('budget', 'proof record exceeds the receipt byte limit');
  }
  return {receipt, wav};
}

export function parseReceipt(bytes: Uint8Array): Receipt {
  const raw = record(json(bytes, MAX_RECEIPT_BYTES, 'receipt'), 'receipt');
  fields(raw, ['version','uid','program','rights','request','verdict','take','evidence','output','levelPlan','permissions','waveform'], 'receipt');
  if (raw.version !== 2) throw new DeskError('receipt', 'unsupported receipt version');
  const take = record(raw.take, 'receipt take');
  fields(take, ['id','device','revision','capture'], 'receipt take');
  const waveform = record(raw.waveform, 'waveform');
  fields(waveform, ['bytes','hash'], 'waveform');
  const uid = hex(raw.uid, 'receipt ID');
  const body: Omit<Receipt, 'uid'> = {
    version: 2,
    program: hex(raw.program, 'program digest'),
    rights: hex(raw.rights, 'rights digest'),
    request: readRequest(raw.request),
    verdict: hex(raw.verdict, 'decision digest'),
    take: {
      id: key(take.id, 'take id'), device: key(take.device, 'device'),
      revision: integer(take.revision, 'revision', 1, 65535),
      capture: hex(take.capture, 'capture digest'),
    },
    evidence: list(raw.evidence, 'track evidence', 1, 2).map(evidence),
    output: signal(raw.output),
    levelPlan: levelPlan(raw.levelPlan),
    permissions: list(raw.permissions, 'permissions', 1, 512).map(id => key(id, 'permission')),
    waveform: {
      bytes: integer(waveform.bytes, 'waveform size', 46, MAX_WAVE_BYTES),
      hash: hex(waveform.hash, 'waveform digest'),
    },
  };
  if (uid !== sha(canonical(body))) throw new DeskError('receipt', 'receipt digest mismatch');
  return {...body, uid};
}

function verifyTrack(item: Evidence, receipt: Receipt): void {
  const {request, take} = receipt;
  if (item.signal.frames !== request.end - request.start ||
      item.signal.peakAt < request.start || item.signal.peakAt >= request.end ||
      (item.signal.lastClipped !== null &&
        (item.signal.lastClipped < request.start || item.signal.lastClipped >= request.end))) {
    throw new DeskError('receipt', 'track summary does not match the requested interval');
  }
  let cursor = request.start;
  for (const piece of item.proofs) {
    if (piece.capture !== take.capture || piece.start !== cursor || piece.end > request.end) {
      throw new DeskError('receipt', 'track proofs do not describe consecutive samples of the declared take');
    }
    cursor = piece.end;
  }
  if (cursor !== request.end) throw new DeskError('receipt', 'track proofs leave an uncovered suffix');
}

function verifyPlan(receipt: Receipt, samples: Int16Array): void {
  const {request, levelPlan} = receipt;
  for (const factor of levelPlan.factors) {
    if (factor.end <= request.start || factor.start >= request.end) continue;
    const start = Math.max(factor.start, request.start);
    const end = Math.min(factor.end, request.end);
    const portion = samples.subarray(start - request.start, end - request.start);
    let peak = 0;
    for (const value of portion) peak = Math.max(peak, Math.abs(value));
    if (peak > levelPlan.limits.maxPeak) {
      throw new DeskError('receipt', 'level plan window exceeds the program peak limit');
    }
    if (factorAt(levelPlan, start) !== factor.factor) {
      throw new DeskError('receipt', 'level plan does not resolve a factor for every delivered frame');
    }
  }
  const covered = levelPlan.factors
    .filter(item => item.end > request.start && item.start < request.end)
    .map(item => ({start: Math.max(item.start, request.start), end: Math.min(item.end, request.end)}));
  let cursor = request.start;
  for (const window of covered) {
    if (window.start !== cursor) throw new DeskError('receipt', 'level plan leaves a gap over the delivered interval');
    cursor = window.end;
  }
  if (cursor !== request.end) throw new DeskError('receipt', 'level plan does not tile the delivered interval');
}

export function inspectPackage(receiptBytes: Uint8Array, wav: Buffer): Receipt {
  const receipt = parseReceipt(receiptBytes);
  if (wav.length !== receipt.waveform.bytes || sha(wav) !== receipt.waveform.hash) {
    throw new DeskError('receipt', 'waveform does not match the receipt');
  }
  const samples = fromWave(wav);
  if (samples.length !== receipt.request.end - receipt.request.start ||
      canonical(measure(samples, receipt.request.start)) !== canonical(receipt.output)) {
    throw new DeskError('receipt', 'waveform and declared output measurement disagree');
  }
  if (receipt.evidence[0]?.track !== 'mic' ||
      (receipt.evidence.length > 1 && receipt.evidence[1]?.track !== 'bed') ||
      (receipt.request.sound !== 'mic' && receipt.evidence.length !== 2)) {
    throw new DeskError('receipt', 'receipt does not cover the declared tracks');
  }
  for (const slice of receipt.evidence) verifyTrack(slice, receipt);
  verifyPlan(receipt, samples);
  return receipt;
}

export function confirmSource(desk: Desk, receiptBytes: Uint8Array, wav: Buffer): Receipt {
  const original = inspectPackage(receiptBytes, wav);
  if (original.program !== desk.programFingerprint || original.rights !== desk.rightsFingerprint) {
    throw new DeskError('receipt', 'source documents do not match the receipt');
  }
  const replay = issue(desk, original.request);
  if ('denied' in replay || replay.receipt.uid !== original.uid || !replay.wav.equals(wav)) {
    throw new DeskError('receipt', 'frozen source evidence cannot reproduce the receipt');
  }
  return original;
}
