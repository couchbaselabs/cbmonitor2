import type { Phase } from '../types/snapshot';
import { findCommonPhases, findPhaseByKey, phaseOccurrences } from './phaseKeys';

function phase(label: string, start: number): Phase {
    return { label, ts_start: `2024-01-01T00:0${start}:00Z`, ts_end: `2024-01-01T00:0${start + 1}:00Z` };
}

describe('phaseOccurrences', () => {
    it('numbers repeated labels from the second occurrence', () => {
        const got = phaseOccurrences([phase('load', 0), phase('Access', 1), phase('access ', 2), phase('access', 3)]);
        expect(got.map((o) => o.key)).toEqual(['load', 'access', 'access#2', 'access#3']);
        expect(got.map((o) => o.label)).toEqual(['load', 'Access', 'access#2', 'access#3']);
    });

    it('keeps a literal # in a label apart from the occurrence suffix', () => {
        const got = phaseOccurrences([phase('access', 0), phase('access', 1), phase('access#2', 2)]);
        expect(got.map((o) => o.key)).toEqual(['access', 'access#2', 'access##2']);
    });

    it('skips unlabelled phases and tolerates missing phases', () => {
        expect(phaseOccurrences([phase(' ', 0), phase('load', 1)]).map((o) => o.key)).toEqual(['load']);
        expect(phaseOccurrences(undefined)).toEqual([]);
    });
});

describe('findCommonPhases', () => {
    it('keeps the occurrences every snapshot has, in the first snapshot order', () => {
        const a = [phase('load', 0), phase('access', 1), phase('access', 2), phase('access', 3)];
        const b = [phase('Access', 0), phase('load', 1), phase('access', 2)];
        expect(findCommonPhases([a, b])).toEqual([
            { key: 'load', label: 'load' },
            { key: 'access', label: 'access' },
            { key: 'access#2', label: 'access#2' },
        ]);
    });

    it('does not match a repeated occurrence against a label containing #', () => {
        const a = [phase('access', 0), phase('access', 1)];
        const b = [phase('access', 0), phase('access#2', 1)];
        expect(findCommonPhases([a, b])).toEqual([{ key: 'access', label: 'access' }]);
    });

    it('is empty without snapshots or without shared phases', () => {
        expect(findCommonPhases([])).toEqual([]);
        expect(findCommonPhases([[phase('load', 0)], [phase('access', 0)]])).toEqual([]);
    });
});

describe('findPhaseByKey', () => {
    const phases = [phase('access', 0), phase('load', 1), phase('Access', 2)];

    it('finds the matching occurrence, not the first phase with the label', () => {
        expect(findPhaseByKey(phases, 'access#2')).toBe(phases[2]);
        expect(findPhaseByKey(phases, 'access')).toBe(phases[0]);
    });

    it('finds a phase whose label contains #', () => {
        const withHash = [phase('access', 0), phase('access#2', 1)];
        expect(findPhaseByKey(withHash, 'access##2')).toBe(withHash[1]);
        expect(findPhaseByKey(withHash, 'access#2')).toBeUndefined();
    });

    it('matches the key case-insensitively', () => {
        expect(findPhaseByKey(phases, 'ACCESS#2')).toBe(phases[2]);
    });

    it('is undefined for an occurrence the snapshot lacks', () => {
        expect(findPhaseByKey(phases, 'access#3')).toBeUndefined();
        expect(findPhaseByKey(undefined, 'access')).toBeUndefined();
    });
});
