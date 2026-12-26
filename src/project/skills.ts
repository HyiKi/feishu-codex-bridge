import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSkill } from '../agent/types';
import { effectiveAnswerStyle, type Project } from './registry';

/** Native skills that are useful for business-facing replies. ELI5 is attached
 * only when the project opted into business mode and the skill is installed in
 * that project's `.agents/skills` directory. */
export function businessSkillsForProject(
  project: Pick<Project, 'cwd' | 'answerStyle'> | undefined,
): AgentSkill[] {
  if (!project || effectiveAnswerStyle(project) !== 'business') return [];
  const path = join(project.cwd, '.agents', 'skills', 'eli5', 'SKILL.md');
  return existsSync(path) ? [{ name: 'eli5', path }] : [];
}
