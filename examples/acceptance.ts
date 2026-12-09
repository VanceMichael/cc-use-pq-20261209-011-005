import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk, compareDecisions } from '../src/stage/desk.js';
import { reviewSlate } from '../src/stage/slate.js';
import { auditStore, readPackage, retain } from '../src/release/store.js';
import { issue } from '../src/release/receipt.js';
import { authority, block, capture, request, rights, solo, soloRequest, stage } from './sample.js';

const sound = capture();
const voice = solo();
const approved = new Desk(stage, rights(), [sound, voice]);
const overload = capture([block('mic', 800, 800, 23000), block('bed', 800, 800, 12000)]);
const louder = new Desk(stage, rights(), [overload, voice]);
const requestA = request();
const requestB = soloRequest();
const first = approved.assess(requestA).decision;
const second = louder.assess(requestA).decision;
assert.equal(first.accepted, true);
assert.equal(second.accepted, true);
assert.equal(second.mixSaturations, 0);
assert.ok(second.output!.peak <= stage.cues[0]!.limits.maxPeak);
assert.notEqual(first.levelPlan!.id, second.levelPlan!.id);
assert.ok(second.levelPlan!.factors[0]!.factor < 256);
assert.equal(compareDecisions(first, second).captureChanged, true);

const distortedMic = block('mic', 800, 800, 32767);
const maskingBed = {
  ...block('bed', 800, 800, 100),
  samples: Int16Array.from({length: 800}, (_, i) => (i % 30 < 15 ? -32767 : 32767)),
};
const distorted = new Desk(stage, rights(), [capture([distortedMic, maskingBed])]).assess(requestA).decision;
assert.equal(distorted.accepted, false);
assert.ok(distorted.reasons.includes('microphone-clipped'));
assert.ok(distorted.reasons.includes('microphone-distortion-window'));
assert.deepEqual(distorted.evidence[0]?.distortion, [{start: 800, end: 1600, clipped: 800}]);

const splitOne = approved.assess(request({id: 'part-one', start: 800, end: 1200}));
const splitTwo = approved.assess(request({id: 'part-two', start: 1200, end: 1600}));
assert.deepEqual(
  Int16Array.from([...splitOne.samples!, ...splitTwo.samples!]),
  approved.assess(requestA).samples,
);
assert.equal(splitOne.decision.levelPlan!.id, splitTwo.decision.levelPlan!.id);

const narrowed = new Desk(stage, rights([
  ...rights().rulings,
  authority({id:'duet-hold',ruling:'hold',start:1150,end:1250}),
]), [sound, voice]);
const summary = reviewSlate(narrowed, {id:'morning',requests:[requestA, requestB]});
assert.equal(summary.accepted, 1);
assert.equal(summary.items[0]?.reasons[0], 'use-held');
assert.equal(summary.items[1]?.accepted, true);

const release = issue(approved, requestA);
assert.ok('receipt' in release);
const root = await mkdtemp(join(tmpdir(), 'stage-evidence-'));
try {
  const a = await retain(root, release);
  assert.equal(a.status, 'written');
  assert.equal((await retain(root, release)).status, 'retained');
  const receipt = await readPackage(a.directory, approved);
  assert.deepEqual(receipt, release.receipt);
  assert.deepEqual((await auditStore(root)).verified, [receipt.uid]);

  const damaged = Buffer.from(sound);
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  assert.throws(() => new Desk(stage, rights(), [damaged, voice]), /capture digest mismatch/);
  assert.equal((await readPackage(a.directory)).uid, receipt.uid);
  console.log(JSON.stringify({
    show: stage.id,
    clean: first.output,
    arranged: {plan: second.levelPlan!.id, peak: second.output!.peak, saturations: second.mixSaturations},
    sourceDistortion: distorted.evidence[0]?.distortion,
    splitPlan: splitOne.decision.levelPlan!.id,
    narrowed: summary.items.map(item => [item.id, item.accepted]),
    verified: receipt.uid,
  }, null, 2));
} finally {
  await rm(root, {recursive: true, force: true});
}
