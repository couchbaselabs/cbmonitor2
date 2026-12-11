import type { Cluster } from '../types/snapshot';

/** The label matcher a cluster filter adds to a PromQL selector. */
export interface ClusterSelector {
    label: 'cluster_name' | 'cluster_uuid';
    value: string;
}

/**
 * The matcher that selects one cluster of a snapshot. Clusters are picked by
 * UUID, but filtered by name: every scraped series carries `cluster_name`, while
 * `cluster_uuid` changes on each reinstall. The UUID is used when the snapshot's metadata
 * gives the cluster no name, when another cluster in the snapshot has the same name
 * (the two would merge), or when the cluster is not in the metadata at all.
 */
export function clusterSelector(clusterId: string, clusters: Cluster[] | undefined): ClusterSelector {
    const list = Array.isArray(clusters) ? clusters : [];
    const name = list.find((c) => c.uid === clusterId)?.name ?? '';
    const shared = list.some((c) => c.uid !== clusterId && c.name === name);
    if (name.trim() === '' || shared) {
        return { label: 'cluster_uuid', value: clusterId };
    }
    return { label: 'cluster_name', value: name };
}

function escapeLabelValue(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// A quoted PromQL string: double or single quoted with backslash escapes, or backtick quoted without.
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g;

/** Whether a label block matches on a cluster label. Quoted values are not label names, so they are skipped. */
function hasClusterMatcher(labels: string): boolean {
    return /\bcluster_(name|uuid)\s*[=!]/.test(labels.replace(QUOTED, '""'));
}

/**
 * Inject a cluster matcher into a PromQL expression. Only metric selectors
 * that already have a label block are changed, which keeps PromQL keywords
 * (sum, by, rate, ...) out of it. Sync Gateway metrics carry no cluster labels
 * and are left alone, as is a selector that already filters by cluster.
 *
 * @param expr - The PromQL expression
 * @param selector - The cluster matcher, from clusterSelector
 * @returns The expression with the cluster matcher added
 */
export function injectClusterFilter(expr: string, selector: ClusterSelector): string {
    return expr.replace(/(\w+)\{([^}]*)\}/g, (match, metric: string, labels: string) => {
        if (metric.startsWith('sgw_') || hasClusterMatcher(labels)) {
            return match;
        }
        const separator = labels.trim() ? ', ' : '';
        return `${metric}{${labels}${separator}${selector.label}="${escapeLabelValue(selector.value)}"}`;
    });
}
