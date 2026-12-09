import type { Phase } from '../types/snapshot';

/**
 * A phase keyed by its occurrence in its snapshot: the first `access` phase is
 * `access`, the second `access#2`, and so on. Labels match case-insensitively
 * and ignore surrounding whitespace, so the key is lowercase; the label keeps
 * the snapshot's own case for display. A `#` in the label is doubled in the
 * key, so a phase labelled `access#2` has the key `access##2` and never
 * matches the second `access`.
 */
export interface PhaseOccurrence {
    key: string;
    label: string;
    phase: Phase;
}

/** The snapshot's phases with their occurrence keys, in snapshot order. Unlabelled phases are skipped. */
export function phaseOccurrences(phases: Phase[] | undefined): PhaseOccurrence[] {
    const seen = new Map<string, number>();
    const out: PhaseOccurrence[] = [];
    for (const phase of Array.isArray(phases) ? phases : []) {
        const label = typeof phase?.label === 'string' ? phase.label.trim() : '';
        if (label === '') {
            continue;
        }
        const norm = label.toLowerCase();
        const n = (seen.get(norm) ?? 0) + 1;
        seen.set(norm, n);
        out.push({
            key: n === 1 ? escapeKey(norm) : `${escapeKey(norm)}#${n}`,
            label: n === 1 ? label : `${label}#${n}`,
            phase,
        });
    }
    return out;
}

function escapeKey(label: string): string {
    return label.replace(/#/g, '##');
}

/**
 * The phase occurrences every snapshot has, in the first snapshot's order. A
 * snapshot with two `access` phases and one with three have `access` and
 * `access#2` in common.
 */
export function findCommonPhases(phaseLists: Array<Phase[] | undefined>): Array<Omit<PhaseOccurrence, 'phase'>> {
    if (phaseLists.length === 0) {
        return [];
    }
    const keySets = phaseLists.map((phases) => new Set(phaseOccurrences(phases).map((o) => o.key)));
    return phaseOccurrences(phaseLists[0])
        .filter((o) => keySets.every((keys) => keys.has(o.key)))
        .map(({ key, label }) => ({ key, label }));
}

/** The phase with the given occurrence key, if the snapshot has it. */
export function findPhaseByKey(phases: Phase[] | undefined, key: string): Phase | undefined {
    const target = key.trim().toLowerCase();
    return phaseOccurrences(phases).find((o) => o.key === target)?.phase;
}
