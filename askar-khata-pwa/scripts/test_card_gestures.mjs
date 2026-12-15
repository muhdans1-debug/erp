import assert from 'node:assert/strict';
import {
  isInteractiveCardChild,
  shouldFlipCardOnPointerEnd,
  formatPaymentChannelLabel
} from '../src/utils/cardGestures.js';

const mockTarget = (matchesInteractive) => ({
  closest: () => (matchesInteractive ? { tagName: 'BUTTON' } : null)
});

// 1. Tap on empty card surface flips
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 2,
    deltaY: -3,
    durationMs: 120,
    intent: 'UNDECIDED',
    target: mockTarget(false),
    isCompact: false
  }),
  true
);

// 2. Tap on interactive child (button/tab dot/link) does NOT flip
assert.equal(isInteractiveCardChild(mockTarget(true)), true);
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 0,
    deltaY: 0,
    durationMs: 90,
    intent: 'UNDECIDED',
    target: mockTarget(true),
    isCompact: false
  }),
  false
);

// 3. Horizontal swipe or vertical scroll does NOT flip
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 3,
    deltaY: 2,
    durationMs: 140,
    intent: 'HORIZONTAL',
    target: mockTarget(false)
  }),
  false
);
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 18,
    deltaY: 0,
    durationMs: 140,
    intent: 'UNDECIDED',
    target: mockTarget(false)
  }),
  false
);
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 0,
    deltaY: 20,
    durationMs: 140,
    intent: 'UNDECIDED',
    target: mockTarget(false)
  }),
  false
);

// 4. Compact card mode does NOT flip (compact mode expands instead)
assert.equal(
  shouldFlipCardOnPointerEnd({
    deltaX: 0,
    deltaY: 0,
    durationMs: 100,
    intent: 'UNDECIDED',
    target: mockTarget(false),
    isCompact: true
  }),
  false
);

// 5. Legacy BenefitPay / Fawri+ references normalize to Counter Settlement
assert.equal(formatPaymentChannelLabel('BenefitPay Fawri+', 'Counter Settlement'), 'Counter Settlement');
assert.equal(formatPaymentChannelLabel('FAWRI+ Verified (Ref: 1234)', 'Counter Settlement'), 'Counter Settlement');
assert.equal(formatPaymentChannelLabel('Cash Settlement', 'Counter Settlement'), 'Cash Settlement');
assert.equal(formatPaymentChannelLabel('', 'Counter Payment'), 'Counter Payment');

console.log('PASS: cardGestures unit tests (all 8 assertions passed)');
