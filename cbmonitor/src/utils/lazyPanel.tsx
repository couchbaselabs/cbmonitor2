import React from 'react';
import { LazyLoader, SceneComponentProps, SceneObject, SceneObjectBase, SceneObjectState } from '@grafana/scenes';

interface LazyPanelState extends SceneObjectState {
    body: SceneObject;
    /** Set once the body has first scrolled into view. */
    seen?: boolean;
}

/**
 * Mounts its body only once it first scrolls into view, and keeps it mounted
 * after. The body activates on mount, so a panel that carries its own `$data`
 * runs its queries only when it is first seen: a page of many panels queries
 * the ones on screen and the rest as they are scrolled to, rather than all at
 * once.
 *
 * The data must be on the body (e.g. VizPanel `$data`), not on an ancestor
 * such as the SceneFlexItem: an ancestor's data activates with the ancestor,
 * whether or not the panel is in view.
 *
 * Give the item that holds the LazyPanel the keepDataActiveOnceSeen behaviour,
 * so the data stays active while the item hides its body.
 */
export class LazyPanel extends SceneObjectBase<LazyPanelState> {
    static Component = ({ model }: SceneComponentProps<LazyPanel>) => {
        const { body, key } = model.useState();
        return (
            <LazyLoader
                key={key ?? ''}
                style={{ width: '100%', height: '100%' }}
                onLoad={() => model.setState({ seen: true })}
            >
                <body.Component model={body} />
            </LazyLoader>
        );
    };
}

/**
 * A behaviour for the item that holds a LazyPanel, such as its SceneFlexItem.
 * Once the panel has been seen, it keeps the panel's data active for as long
 * as the item is active. A hidden SceneFlexItem unmounts its body, and the
 * panel's data with it; a panel hidden for having no data would otherwise
 * stop following the time range and never show again.
 *
 * While the item is hidden, the data also runs its queries without waiting
 * for the panel to be in view. A panel scrolled out of view defers its
 * queries until it is back in view, and a hidden panel never comes back
 * into view.
 */
export function keepDataActiveOnceSeen(lazy: LazyPanel) {
    return (item: SceneObject) => {
        const data = () => lazy.state.body.state.$data;
        const isHidden = () => Boolean((item.state as { isHidden?: boolean }).isHidden);

        let release: (() => void) | undefined;
        const hold = () => {
            const $data = data();
            if (!release && $data) {
                release = $data.activate();
            }
        };
        if (lazy.state.seen) {
            hold();
        }
        const seenSub = lazy.subscribeToState((state) => {
            if (state.seen) {
                hold();
            }
        });

        let bypassing = false;
        const followHidden = () => {
            if (isHidden() !== bypassing) {
                bypassing = isHidden();
                data()?.bypassIsInViewChanged?.(bypassing);
            }
        };
        followHidden();
        const hiddenSub = item.subscribeToState(followHidden);

        return () => {
            seenSub.unsubscribe();
            hiddenSub.unsubscribe();
            if (bypassing) {
                data()?.bypassIsInViewChanged?.(false);
            }
            release?.();
        };
    };
}
