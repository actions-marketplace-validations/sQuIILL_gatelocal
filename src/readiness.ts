/**
 * What a rule's marked findings say about its level. The thresholds are deliberately plain: a
 * rule earns a stricter level on enough marks with few false alarms, and is called noisy early.
 */
import type { Level } from './config.js';
import type { RuleStats } from './log.js';

/** Marked findings needed before a rule is judged ready for a stricter level. */
export const MIN_MARKED = 10;
/** Marked findings enough to call a rule noisy. */
export const MIN_NOISY = 5;
export const MAX_FALSE_READY = 0.1;
export const MIN_FALSE_NOISY = 0.3;

/** Share of false alarms among marked findings, null before the first mark. */
export function falseShare(s: RuleStats): number | null {
  const marked = s.hit + s.false;
  return marked === 0 ? null : s.false / marked;
}

/** The next step for a rule; `level` is null for a rule no longer in the rule file. */
export function nextStep(s: RuleStats, level: Level | null): string {
  if (level === null) return 'not in the rule file';
  const marked = s.hit + s.false;
  const share = falseShare(s);
  if (share !== null && marked >= MIN_NOISY && share >= MIN_FALSE_NOISY) return 'noisy: narrow it, or move the instruction to prose';
  if (marked < MIN_MARKED) return `mark ${MIN_MARKED - marked} more to judge`;
  if ((share as number) > MAX_FALSE_READY) return 'keep the level: too many false alarms to raise it';
  if (level === 'shadow') return 'ready for warn';
  if (level === 'warn') return 'ready for enforce';
  return 'holding at enforce';
}
