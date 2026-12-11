import type { Cluster } from '../types/snapshot';
import { clusterSelector, injectClusterFilter } from './clusterFilter';

const clusters: Cluster[] = [
    { uid: 'u1', name: 'perf-a' },
    { uid: 'u2', name: ' ' },
    { uid: 'u3', name: 'shared' },
    { uid: 'u4', name: 'shared' },
];

describe('clusterSelector', () => {
    it('filters a named cluster by its name', () => {
        expect(clusterSelector('u1', clusters)).toEqual({ label: 'cluster_name', value: 'perf-a' });
    });

    it('matches the name exactly as given, surrounding whitespace included', () => {
        expect(clusterSelector('u5', [{ uid: 'u5', name: ' perf-b ' }, { uid: 'u6', name: 'perf-b' }]))
            .toEqual({ label: 'cluster_name', value: ' perf-b ' });
    });

    it('falls back to the UUID for a cluster without a name', () => {
        expect(clusterSelector('u2', clusters)).toEqual({ label: 'cluster_uuid', value: 'u2' });
    });

    it('falls back to the UUID when another cluster has the same name', () => {
        expect(clusterSelector('u3', clusters)).toEqual({ label: 'cluster_uuid', value: 'u3' });
    });

    it('falls back to the UUID for a cluster missing from the metadata', () => {
        expect(clusterSelector('u9', clusters)).toEqual({ label: 'cluster_uuid', value: 'u9' });
        expect(clusterSelector('u1', undefined)).toEqual({ label: 'cluster_uuid', value: 'u1' });
    });
});

describe('injectClusterFilter', () => {
    const byName = { label: 'cluster_name' as const, value: 'perf-a' };

    it('adds the matcher to every selector with a label block', () => {
        expect(injectClusterFilter('sum by (instance) (rate(kv_ops{job="s"}[1m])) / kv_total{job="s"}', byName))
            .toBe('sum by (instance) (rate(kv_ops{job="s", cluster_name="perf-a"}[1m])) / kv_total{job="s", cluster_name="perf-a"}');
    });

    it('adds the UUID matcher when given one', () => {
        expect(injectClusterFilter('kv_ops{job="s"}', { label: 'cluster_uuid', value: 'u2' }))
            .toBe('kv_ops{job="s", cluster_uuid="u2"}');
    });

    it('fills an empty label block without a separator', () => {
        expect(injectClusterFilter('kv_ops{}', byName)).toBe('kv_ops{cluster_name="perf-a"}');
    });

    it('leaves Sync Gateway metrics alone', () => {
        expect(injectClusterFilter('sgw_ops{job="s"}', byName)).toBe('sgw_ops{job="s"}');
    });

    it('leaves a selector that already filters by either cluster label', () => {
        expect(injectClusterFilter('kv_ops{job="s", cluster_uuid="u1"}', byName)).toBe('kv_ops{job="s", cluster_uuid="u1"}');
        expect(injectClusterFilter('kv_ops{job="s",cluster_name="b"}', byName)).toBe('kv_ops{job="s",cluster_name="b"}');
    });

    it('does not take a quoted value that mentions a cluster label for a matcher', () => {
        expect(injectClusterFilter('kv_ops{job="s",bucket="cluster_name=other"}', byName))
            .toBe('kv_ops{job="s",bucket="cluster_name=other", cluster_name="perf-a"}');
        expect(injectClusterFilter('kv_ops{bucket=~"x\\"cluster_uuid=u1"}', byName))
            .toBe('kv_ops{bucket=~"x\\"cluster_uuid=u1", cluster_name="perf-a"}');
        expect(injectClusterFilter("kv_ops{bucket='cluster_name=other'}", byName))
            .toBe("kv_ops{bucket='cluster_name=other', cluster_name=\"perf-a\"}");
    });

    it('escapes a newline in the name', () => {
        expect(injectClusterFilter('kv_ops{job="s"}', { label: 'cluster_name', value: 'a\nb' }))
            .toBe('kv_ops{job="s", cluster_name="a\\nb"}');
    });

    it('escapes quotes and backslashes in the name', () => {
        expect(injectClusterFilter('kv_ops{job="s"}', { label: 'cluster_name', value: 'a"b\\c' }))
            .toBe('kv_ops{job="s", cluster_name="a\\"b\\\\c"}');
    });
});
