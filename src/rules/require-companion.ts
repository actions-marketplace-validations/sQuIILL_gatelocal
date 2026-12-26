import { basename, extname } from 'node:path';
import type { RequireCompanionRule } from '../config.js';
import { coveredFiles, matcher, violation, type RuleCheck } from './types.js';

/** A covered change needs at least one other changed file matching each companion glob. */
export const checkRequireCompanion: RuleCheck<RequireCompanionRule> = (rule, changes) =>
  coveredFiles(rule, changes).flatMap((file) => {
    const stem = basename(file.path, extname(file.path));
    // Deleting a companion does not bring the change it asks for.
    const others = changes.files.filter((f) => f.path !== file.path && f.status !== 'deleted').map((f) => f.path);
    return rule.companions
      .map((glob) => glob.replaceAll('{stem}', () => stem.replace(/[*?[\]{}()!+@|]/g, '\\$&')))
      .filter((glob) => !others.some(matcher([glob])))
      .map((glob) => violation(rule, file.path, null, `no change matching ${glob}`));
  });
