import type { ForbidStagedPathRule } from '../config.js';
import { matcher, violation, type RuleCheck } from './types.js';

/**
 * Flags files at a forbidden path whose change status is in `on`. By default that is every
 * status except `deleted`, so removing such a file is allowed.
 */
export const checkForbidStagedPath: RuleCheck<ForbidStagedPathRule> = (rule, changes) => {
  const inScope = matcher(rule.files);
  const exempt = matcher(rule.allow);
  const covered = (path: string) => inScope(path) && !exempt(path);
  // Moving a protected file away removes it from where the rule protects it.
  const movedAway = rule.on.includes('deleted') || (rule.on.includes('renamed') && !rule.on.includes('added'));
  return changes.files.flatMap((file) => {
    if (rule.on.includes(file.status) && covered(file.path)) return [violation(rule, file.path, null, `${file.status} ${file.path}`)];
    if (file.status !== 'renamed' || !movedAway || file.oldPath === undefined || !covered(file.oldPath)) return [];
    return [violation(rule, file.path, null, `renamed ${file.oldPath} → ${file.path}`)];
  });
};
