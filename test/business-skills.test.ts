import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { businessSkillsForProject } from '../src/project/skills';

const roots: string[] = [];

function project(answerStyle?: 'business' | 'technical'): {
  cwd: string;
  answerStyle?: 'business' | 'technical';
} {
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-business-skills-'));
  roots.push(cwd);
  return { cwd, ...(answerStyle ? { answerStyle } : {}) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('businessSkillsForProject', () => {
  it('attaches an installed ELI5 skill to business projects', () => {
    const p = project('business');
    const skillDir = join(p.cwd, '.agents', 'skills', 'eli5');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# ELI5\n');

    expect(businessSkillsForProject(p)).toEqual([
      { name: 'eli5', path: join(skillDir, 'SKILL.md') },
    ]);
  });

  it('does not attach business skills to technical or missing installs', () => {
    const technical = project('technical');
    const business = project('business');
    expect(businessSkillsForProject(technical)).toEqual([]);
    expect(businessSkillsForProject(business)).toEqual([]);
  });
});
