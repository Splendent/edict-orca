import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inputOutcome } from '../src/workflow.mjs';

// Contract test against every send receipt shape recorded in run_196d0722f532 (IDs and paths replaced, bodies removed),
// with what each one actually did: only a dispatch_input effect accepted (or a plain message receipt) delivered text.
const fixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/orca-receipts.json', import.meta.url), 'utf8'));
const expected = { delivered: 'delivered', 'delivered-unverified': 'delivered', 'not-sent': 'not-sent', 'pending (not delivered)': 'awaiting-start' };

test('every recorded Orca send receipt is judged by whether its input reached the agent', () => {
  const sends = fixtures.receipts.filter(x => x.command === 'send' && x.orcaEnvelope.ok === true);
  assert.ok(sends.length >= 9);
  for (const x of sends) assert.equal(inputOutcome(x.orcaEnvelope.result), expected[x.expectedEdict.message], x.id);
});

test('recorded worker-start receipts without input are not counted as delivered', () => {
  const starts = fixtures.receipts.filter(x => x.command === 'worker-start' && x.orcaEnvelope.ok === true);
  for (const x of starts) {
    const input = (x.orcaEnvelope.result.effects || []).some(e => e.kind === 'dispatch_input' && e.state === 'accepted');
    if (Array.isArray(x.orcaEnvelope.result.effects)) assert.equal(inputOutcome(x.orcaEnvelope.result) === 'delivered', input, x.id);
  }
});
