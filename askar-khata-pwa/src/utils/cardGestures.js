/**
 * Shared gesture & payment display helpers for Layali Khata wallet cards.
 */

const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="tab"]';

/**
 * Returns true when a pointer/touch event originated inside an interactive child element
 * (e.g. carousel pagination dot, Counter Pass beacon button, or action link).
 */
export function isInteractiveCardChild(target) {
  return Boolean(
    target &&
    typeof target.closest === 'function' &&
    target.closest(INTERACTIVE_SELECTOR)
  );
}

/**
 * Determines whether a completed touch or mouse interaction on the wallet card
 * represents a deliberate tap/click (flip card) vs a swipe, vertical scroll, or child button press.
 */
export function shouldFlipCardOnPointerEnd({
  deltaX = 0,
  deltaY = 0,
  durationMs = 0,
  intent = 'UNDECIDED',
  target = null,
  isCompact = false
}) {
  if (isCompact) return false;
  if (intent === 'HORIZONTAL' || intent === 'VERTICAL') return false;
  if (Math.abs(deltaX) >= 10 || Math.abs(deltaY) >= 12) return false;
  if (durationMs > 650) return false;
  if (isInteractiveCardChild(target)) return false;
  return true;
}

/**
 * Normalizes payment labels and channels so legacy references render cleanly as Store Counter Settlements.
 */
export function formatPaymentChannelLabel(channelOrRef, fallback = 'Store Counter Settlement') {
  const raw = String(channelOrRef || '').trim();
  if (!raw) return fallback;
  if (/benefit|fawri/i.test(raw)) return fallback;
  return raw;
}
