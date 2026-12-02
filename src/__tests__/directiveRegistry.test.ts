// ---------------------------------------------------------------------------
// directiveRegistry.test.ts
// The registry's assembly from the data files under registry/, and the two
// per-file listings built from it.
//
// The order the entries are written in is the order completion and the
// dictionary present them, so assembling them must lose nothing and keep that
// order.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { getAllDirectives, getDirectivesByCategory, getDirectivesForFile } from '../directiveRegistry';
import { PROPS_ADDITIONAL, PROPS_CORE, PROPS_MISC } from '../registry/propsDirectives';
import { TRANSFORMS_ADDITIONAL, TRANSFORMS_CORE } from '../registry/transformsDirectives';
import { PROPS_SPEC_COMPLETENESS } from '../registry/propsSpecDirectives';
import { TRANSFORMS_SPEC_COMPLETENESS } from '../registry/transformsSpecDirectives';

const SECTIONS = [
  PROPS_CORE,
  TRANSFORMS_CORE,
  PROPS_ADDITIONAL,
  TRANSFORMS_ADDITIONAL,
  PROPS_MISC,
  PROPS_SPEC_COMPLETENESS,
  TRANSFORMS_SPEC_COMPLETENESS,
];

const ident = (d: { key: string; appliesTo: string }) => `${d.appliesTo}:${d.key}`;

describe('registry assembly', () => {
  it('holds every entry of every data file, in the order they were written', () => {
    expect(getAllDirectives().map(ident)).toEqual(SECTIONS.flat().map(ident));
  });

  it('attaches a support level to every entry', () => {
    for (const d of getAllDirectives()) expect(d.support, d.key).toMatch(/^(simulated|documented|ignored)$/);
  });
});

// A new props.conf attribute goes in propsDirectives.ts, and the sweep of the
// spec in propsSpecDirectives.ts holds the others. An attribute in both files
// is in the registry two times, and completion and the dictionary show it
// two times (#3).
describe('the two props data files', () => {
  it('hold each attribute exactly one time between them', () => {
    const handWritten = [...PROPS_CORE, ...PROPS_ADDITIONAL, ...PROPS_MISC].map(ident);
    const sweep = PROPS_SPEC_COMPLETENESS.map(ident);
    const all = [...handWritten, ...sweep];
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
  });

  it('do the same for the two transforms data files', () => {
    const all = [...TRANSFORMS_CORE, ...TRANSFORMS_ADDITIONAL, ...TRANSFORMS_SPEC_COMPLETENESS].map(ident);
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([]);
  });
});

describe('getDirectivesForFile', () => {
  it.each(['props.conf', 'transforms.conf'] as const)('lists %s entries and the ones that apply to both', (file) => {
    const listed = getDirectivesForFile(file);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((d) => d.appliesTo === file || d.appliesTo === 'both')).toBe(true);
    expect(listed.map(ident)).toEqual(
      getAllDirectives()
        .filter((d) => d.appliesTo === file || d.appliesTo === 'both')
        .map(ident),
    );
  });

  it('includes `disabled`, which applies to both files, in each', () => {
    expect(getDirectivesForFile('props.conf').some((d) => d.key === 'disabled')).toBe(true);
    expect(getDirectivesForFile('transforms.conf').some((d) => d.key === 'disabled')).toBe(true);
  });
});

describe('getDirectivesByCategory', () => {
  it('partitions the file listing by category without losing or reordering an entry', () => {
    const byCategory = getDirectivesByCategory('props.conf');
    for (const [category, entries] of byCategory) {
      expect(entries.every((d) => d.category === category)).toBe(true);
    }
    const regrouped = [...byCategory.values()].flat().map(ident).sort();
    expect(regrouped).toEqual(getDirectivesForFile('props.conf').map(ident).sort());
    expect(byCategory.get('Time Configuration')?.[0]?.key).toBe('TIME_PREFIX');
  });

  it('leaves out entries that belong to the other file', () => {
    const keys = [...getDirectivesByCategory('transforms.conf').values()].flat().map((d) => d.appliesTo);
    expect(keys).not.toContain('props.conf');
  });
});
