import { SceneAppPage, EmbeddedScene, SceneFlexLayout, SceneFlexItem } from '@grafana/scenes';
import { ROUTES, prefixRoute, ROUTE_PATHS, distinctSnapshotIds } from '../../utils/utils.routing';
import { locationService } from '@grafana/runtime';
import React from 'react';
import { layoutService } from '../../services/layoutService';
import { createNoUrlSyncTimeRange, syncTimeRangesToPhase, syncTimeRangesToFullRange, NoUrlSyncTimeRange } from '../../utils/timeRange';
import { loadSnapshots, findCommonServicesInSnapshots, findCommonProductsInSnapshots, findCommonPhasesInSnapshots, formatSnapshotInfo, getMaxSnapshotDuration, CommonPhase, LoadedSnapshot } from '../../services/snapshotLoader';
import { sceneCacheService } from '../../services/sceneCache';
import { buildServiceTabs } from '../../services/pageBuilder';
import { StatusScene } from '../SceneComponents/StatusScene';
import { InputScene } from '../SceneComponents/InputScene';
import { SettingsDropdown } from '../SettingsDropdown/SettingsDropdown';
import { CompareDashboardHeader } from '../DashboardHeader/CompareDashboardHeader';
import { OverlapToggle } from '../DashboardHeader/actions/OverlapToggle';
import { datasourceCapabilitiesService } from '../../services/datasourceCapabilities';

// Global overlap mode (when true, hide columns and show placeholders)
let overlapMode = false;
// Key of the selected common phase, or null for the full range
let comparePhase: string | null = null;
function isOverlapModeEnabled() {
    return overlapMode;
}

function invalidateComparisonTabs() {
    const ctx = getComparisonContext();
    if (ctx && ctx.commonServices) {
        const tabs = buildServiceTabs({
            snapshotIds: ctx.snapshotIds,
            services: ctx.commonServices,
            mode: 'comparison',
            routePrefix: ROUTES.Compare,
            timeRanges: getComparisonTimeRanges(),
            overlapMode: isOverlapModeEnabled(),
            overlapEndTimeSeconds: ctx.overlapEndTimeSeconds,
            products: ctx.commonProducts,
        });
        comparisonPage.setState({ tabs });
    }
}

function setOverlapMode(value: boolean) {
    overlapMode = value;
    writeCompareUrl({ view: value ? OVERLAP_VIEW : null });
    invalidateComparisonTabs();
}

function setComparePhase(key: string | null) {
    comparePhase = key;
    writeCompareUrl({ phase: key });
}

// The compare view and phase live in the URL, so a shared link opens the
// same view: `view=overlap` (absent for side by side) and `phase=<key>`, the
// phase's occurrence key (`access`, `access#2`, see utils/phaseKeys).
const OVERLAP_VIEW = 'overlap';

function writeCompareUrl(update: { view?: string | null; phase?: string | null }) {
    const params = locationService.getSearchObject();
    const changes: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(update)) {
        if (value !== undefined && (params[name] ?? null) !== value) {
            changes[name] = value;
        }
    }
    if (Object.keys(changes).length > 0) {
        locationService.partial(changes, true);
    }
}

// React component that subscribes to overlap state and renders the unified
// CompareDashboardHeader. The header owns title list, common phase pills, and
// the action row (overlap toggle + future actions + settings dropdown).
interface CompareHeaderContainerProps {
    items: Array<{ id: string; meta: import('types/snapshot').SnapshotMetadata; title?: string }>;
    commonPhases: CommonPhase[];
    initialPhase: string | null;
    onSelectCommonPhase: (key: string) => void;
    onSelectFullRange: () => void;
}

function CompareHeaderContainer(props: CompareHeaderContainerProps) {
    const { onSelectCommonPhase, onSelectFullRange } = props;
    const [overlap, setOverlap] = React.useState(isOverlapModeEnabled());
    const [activePhase, setActivePhase] = React.useState<string | null>(props.initialPhase);
    const [overlapAvailable, setOverlapAvailable] = React.useState(
        datasourceCapabilitiesService.isOverlapEnabled(),
    );

    // The overlap path routes `job=~"a|b"` to the gateway's overlap seam, so
    // the toggle is only offered when the gateway reports overlap support.
    // load() is read for its result as well as subscribed to: capabilities may
    // already have resolved between first render and this effect, and listeners
    // are only notified on the fetch that completes the load.
    React.useEffect(() => {
        let active = true;
        datasourceCapabilitiesService.load().then((caps) => {
            if (active) {
                setOverlapAvailable(caps.overlapEnabled);
            }
        });
        const unsubscribe = datasourceCapabilitiesService.subscribe((caps) => setOverlapAvailable(caps.overlapEnabled));
        return () => {
            active = false;
            unsubscribe();
        };
    }, []);

    // If overlap support is absent but the mode was somehow left on, force it
    // off so tabs rebuild in side-by-side mode.
    if (!overlapAvailable && overlap) {
        setOverlap(false);
    }
    React.useEffect(() => {
        if (!overlapAvailable && isOverlapModeEnabled()) {
            setOverlapMode(false);
        }
    }, [overlapAvailable]);

    const compareSettingsDropdown = React.useMemo(() => new SettingsDropdown({
        snapshotId: '',
        clusters: [],
        onLayoutChange: () => {
            sceneCacheService.clearAll();
            invalidateComparisonTabs();
        },
        onHideEmptyChange: () => {
            sceneCacheService.clearAll();
            invalidateComparisonTabs();
        },
        showClusterSection: false,
        showHideEmptySection: true,
    }), []);

    const selectPhase = React.useCallback((key: string) => {
        onSelectCommonPhase(key);
        setActivePhase(key);
        setComparePhase(key);
    }, [onSelectCommonPhase]);

    const selectFullRange = React.useCallback(() => {
        onSelectFullRange();
        setActivePhase(null);
        setComparePhase(null);
    }, [onSelectFullRange]);

    // Overlap aligns whole runs on their start, so turning it on returns the
    // side-by-side ranges to the full snapshot and drops the phase.
    const onToggleOverlap = React.useCallback(() => {
        const next = !overlap;
        if (next) {
            selectFullRange();
        }
        setOverlap(next);
        setOverlapMode(next);
    }, [overlap, selectFullRange]);

    const actions = [
        ...(overlapAvailable
            ? [{ key: 'overlap', render: () => React.createElement(OverlapToggle, { active: overlap, onToggle: onToggleOverlap }) }]
            : []),
    ];

    return React.createElement(CompareDashboardHeader, {
        items: props.items,
        commonPhases: props.commonPhases,
        activePhase,
        onSelectCommonPhase: selectPhase,
        onSelectFullRange: selectFullRange,
        overlapEnabled: overlap,
        settingsDropdown: compareSettingsDropdown,
        actions,
    });
}

// This page is used to compare multiple snapshots
export const comparisonPage = new SceneAppPage({
    title: '',
    url: prefixRoute(ROUTE_PATHS.compare()),
    routePath: `${ROUTES.Compare}/*`,
    getScene: () => new EmbeddedScene({
        body: new SceneFlexLayout({
            direction: 'column',
            children: [
                new SceneFlexItem({
                    body: new InputScene({
                        mode: 'multiple',
                        minInputs: 2,
                        maxInputs: 6,
                        placeholder: 'Snapshot ID',
                        submitLabel: 'Compare',
                        // Branded header matching cbmonitor landing page
                        title: 'Compare Snapshots',
                        subtitle: 'Enter 2 to 6 snapshot IDs to compare performance metrics side by side.',
                        iconName: 'columns',
                        iconSize: 'xxxl'
                    }) as any,
                }),
            ],
        }),
    }),
});

// Holds the last computed comparison context (snapshot IDs and common services)
let lastComparisonContext: {
    snapshotIds: string[];
    commonServices: string[];
    commonProducts: string[];
    commonPhases: CommonPhase[];
    overlapEndTimeSeconds: number;
} | null = null;

// Public getter for other modules to use when building dashboards
export function getComparisonContext() {
    return lastComparisonContext;
}

interface LoadedComparison {
    snapshotIds: string[];
    snapshots: LoadedSnapshot[];
    commonServices: string[];
    commonProducts: string[];
    commonPhases: CommonPhase[];
    overlapEndTimeSeconds: number;
}

const comparePath = prefixRoute(ROUTE_PATHS.compare());

// Local non-URL-synced time ranges for snapshots
let timeRanges: NoUrlSyncTimeRange[] = [];

export function getComparisonTimeRanges() {
    return timeRanges;
}

// Add activation handler to fetch and validate snapshots
comparisonPage.addActivationHandler(() => {
    // Resolve gateway capabilities early so the overlap affordance is gated
    // before the compare header mounts.
    datasourceCapabilitiesService.load();

    const initialParams = locationService.getSearchObject();
    if (initialParams.refresh) {
        locationService.partial({ refresh: null }, true);
    }

    // Force single-panel-per-row layout while on compare page; restore on leave
    const previousLayout = layoutService.getLayout();
    if (previousLayout !== 'rows') {
        layoutService.setLayout('rows');
    }
    // Track currently loaded snapshot IDs to avoid reloading
    let currentLoadedSnapshotIds: string[] = [];
    let currentSnapshotSignature = '';
    // The comparison on screen, kept so a URL that changes only the view or
    // phase is applied without refetching the snapshots.
    let loaded: LoadedComparison | null = null;
    // Bumped by every load and on deactivation; a load that finds it changed
    // is stale and leaves the page and the URL alone.
    let loadGeneration = 0;
    // Remounts the header, so it starts from the applied view and phase.
    let headerRevision = 0;

    const getSnapshotIdsFromParams = (): string[] => {
        const params = locationService.getSearchObject();

        let snapshotIds: string[] = [];
        if (Array.isArray(params.snapshot)) {
            snapshotIds = params.snapshot as string[];
        } else if (typeof params.snapshot === 'string') {
            snapshotIds = [params.snapshot];
        }

        return snapshotIds.filter((id) => typeof id === 'string');
    };

    // The view and phase the URL asks for, limited to what the comparison
    // supports: overlap needs the gateway, and a phase applies only side by
    // side and only if every snapshot has it.
    const requestedCompareState = (commonPhases: CommonPhase[]) => {
        const params = locationService.getSearchObject();
        const overlap = params.view === OVERLAP_VIEW && datasourceCapabilitiesService.isOverlapEnabled();
        const requestedPhase = typeof params.phase === 'string' ? params.phase.trim().toLowerCase() : '';
        const phase = !overlap && commonPhases.some((p) => p.key === requestedPhase) ? requestedPhase : null;
        return { overlap, phase };
    };

    // Applies the URL's view and phase to the loaded comparison: the time
    // ranges, the tabs and the header.
    const applyCompareState = (comparison: LoadedComparison) => {
        const { snapshotIds, snapshots, commonServices, commonProducts, commonPhases, overlapEndTimeSeconds } = comparison;
        const { overlap, phase } = requestedCompareState(commonPhases);
        overlapMode = overlap;
        comparePhase = phase;
        writeCompareUrl({ view: overlap ? OVERLAP_VIEW : null, phase });

        syncTimeRangesToFullRange(timeRanges, snapshots);
        if (phase) {
            syncTimeRangesToPhase(timeRanges, snapshots, phase);
        }

        const tabs = buildServiceTabs({
            snapshotIds,
            services: commonServices,
            mode: 'comparison',
            routePrefix: ROUTES.Compare,
            timeRanges,
            overlapMode: overlap,
            overlapEndTimeSeconds,
            products: commonProducts,
        });

        const headerItems = snapshots.map((s, idx) => ({
            id: s.id,
            meta: s.snapshot.metadata,
            title: `Snapshot ${String.fromCharCode(65 + idx)}`,
        }));
        headerRevision += 1;
        comparisonPage.setState({
            // Render the unified compare header (title list + common phase pills + actions)
            renderTitle: () => React.createElement(CompareHeaderContainer, {
                key: headerRevision,
                items: headerItems,
                commonPhases,
                initialPhase: phase,
                // Clicking a common phase sets all time ranges to that phase
                onSelectCommonPhase: (key: string) => syncTimeRangesToPhase(timeRanges, snapshots, key),
                onSelectFullRange: () => syncTimeRangesToFullRange(timeRanges, snapshots),
            }),
            // Clear controls to avoid duplicate pickers above tabs
            controls: [],
            tabs,
            subTitle: '',
        });
    };

    // Function to load snapshots for comparison based on current URL
    const loadSnapshotsFromUrl = () => {
        const requestedIds = getSnapshotIdsFromParams();
        const snapshotIds = distinctSnapshotIds(requestedIds);

        // When snapshot count is invalid, show input page instead of error.
        // A single id (e.g. from the single-snapshot view's "Compare" button)
        // pre-fills the first input instead of starting from a blank form.
        // A link that names one snapshot several times says so.
        if (snapshotIds.length < 2 || snapshotIds.length > 6) {
            loadGeneration += 1;
            loaded = null;
            const repeated = snapshotIds.length === 1 && requestedIds.filter((id) => id.trim().length > 0).length > 1;
            showCompareInput(
                repeated ? `Snapshot ${snapshotIds[0]} was given more than once. Enter at least 2 different snapshots to compare.` : undefined,
                snapshotIds.length === 1 ? snapshotIds : undefined,
            );
            currentLoadedSnapshotIds = [];
            return;
        }

        // Check if we need to reload (different set of snapshots)
        const snapshotsChanged = snapshotIds.length !== currentLoadedSnapshotIds.length ||
            !snapshotIds.every((id, idx) => id === currentLoadedSnapshotIds[idx]);

        if (!snapshotsChanged) {
            return;
        }

        // Show loading message
        showStatusMessage(`Loading ${snapshotIds.length} snapshots...`, 'info');

        // Fetch snapshots data
        const generation = ++loadGeneration;
        const isStale = () => generation !== loadGeneration;
        const fetchSnapshots = async () => {
            try {
                // Update currently loaded snapshots
                currentLoadedSnapshotIds = snapshotIds;
                currentSnapshotSignature = snapshotIds.join('|');
                loaded = null;

                // Invalidate cached scenes when snapshot set changes
                sceneCacheService.clearAll();

                // Fetch all snapshots using unified loader. The view comes from
                // the URL and overlap needs the gateway, so wait for its
                // capabilities (requested on activation) as well.
                const snapshots = await loadSnapshots(snapshotIds);
                await datasourceCapabilitiesService.load();
                if (isStale()) {
                    return;
                }

                // Find common services, products, and phases using utility functions
                const comparison: LoadedComparison = {
                    snapshotIds,
                    snapshots,
                    commonServices: findCommonServicesInSnapshots(snapshots),
                    commonProducts: findCommonProductsInSnapshots(snapshots),
                    commonPhases: findCommonPhasesInSnapshots(snapshots),
                    overlapEndTimeSeconds: Math.max(1, Math.floor(getMaxSnapshotDuration(snapshots.map((s) => s.metadata)) / 1000)),
                };
                const { commonServices, commonProducts, commonPhases, overlapEndTimeSeconds } = comparison;

                // Build success message with snapshot info
                const snapshotInfo = formatSnapshotInfo(snapshots);

                // Persist comparison context for later use when building dashboards
                lastComparisonContext = {
                    snapshotIds: [...snapshotIds],
                    commonServices,
                    commonProducts,
                    commonPhases,
                    overlapEndTimeSeconds,
                };

                const successMessage = `Successfully loaded ${snapshots.length} snapshots:\n\n${snapshotInfo}\n\nCommon phases (${commonPhases.length}): ${commonPhases.map((p) => p.label).join(', ') || 'none'}\n\n✓ All snapshots validated and ready for comparison!`;

                showStatusMessage(successMessage, 'success');

                // Create per-snapshot, non-URL-synced time ranges and pickers
                timeRanges = snapshots.map(() => createNoUrlSyncTimeRange());
                loaded = comparison;
                applyCompareState(comparison);
            } catch (error) {
                if (isStale()) {
                    return;
                }
                const errorMessage = error instanceof Error ? error.message : 'Failed to load snapshots';
                showStatusMessage(`Error loading snapshots: ${errorMessage}`, 'error');
                currentLoadedSnapshotIds = [];
                lastComparisonContext = null;
            }
        };

        fetchSnapshots();
    };

    // Load snapshots immediately on mount
    loadSnapshotsFromUrl();

    // Subscribe to URL changes: reload when the snapshot IDs change, and
    // re-apply the view and phase when only those change. The page's own URL
    // writes match the applied state, so they apply nothing.
    const urlSubscription = locationService.getHistory().listen(() => {
        if (!locationService.getLocation().pathname.startsWith(comparePath)) {
            return;
        }
        const nextSignature = distinctSnapshotIds(getSnapshotIdsFromParams()).join('|');
        if (nextSignature !== currentSnapshotSignature) {
            loadSnapshotsFromUrl();
            return;
        }
        if (loaded) {
            const requested = requestedCompareState(loaded.commonPhases);
            if (requested.overlap !== overlapMode || requested.phase !== comparePhase) {
                applyCompareState(loaded);
            }
        }
    });

    // Return deactivation handler
    return () => {
        urlSubscription();
        loadGeneration += 1;
        loaded = null;
        // Restore previous layout mode when leaving compare page
        if (layoutService.getLayout() !== previousLayout) {
            layoutService.setLayout(previousLayout);
        }
        // Clear cached scenes to free memory upon leaving compare page
        sceneCacheService.clearAll();
    };
});

// Helper function to show status message
function showStatusMessage(message: string, status: 'success' | 'error' | 'info') {
    comparisonPage.setState({
        title: '',
        subTitle: status === 'error' ? 'Error occurred' : status === 'success' ? 'Ready' : 'Loading',
        tabs: undefined,
        controls: undefined,
        renderTitle: undefined,
        getScene: () => new EmbeddedScene({
            body: new SceneFlexLayout({
                direction: 'column',
                children: [
                    new SceneFlexItem({
                        body: new StatusScene({ message, status }) as any,
                    }),
                ],
            }),
        }),
    });
}

// Helper: Show input page for entering snapshot IDs. prefillIds seeds the
// input row(s). Used when arriving via a single-snapshot id (e.g. the
// "Compare" button on the snapshot view page).
function showCompareInput(infoMessage?: string, prefillIds?: string[]) {
    comparisonPage.setState({
        title: '',
        subTitle: '',
        tabs: undefined,
        controls: undefined,
        renderTitle: undefined,
        getScene: () => new EmbeddedScene({
            body: new SceneFlexLayout({
                direction: 'column',
                children: [
                    new SceneFlexItem({
                        body: new InputScene({
                            mode: 'multiple',
                            minInputs: 2,
                            maxInputs: 6,
                            placeholder: 'Snapshot ID',
                            submitLabel: 'Compare',
                            errorMessage: infoMessage,
                            initialValues: prefillIds,
                            // Branded header matching cbmonitor landing page
                            title: 'Compare Snapshots',
                            subtitle: 'Enter 2 to 6 snapshot IDs to compare performance metrics side by side.',
                            iconName: 'columns',
                            iconSize: 'xxxl'
                        }) as any
                    }),
                ],
            }),
        }),
    });
}
