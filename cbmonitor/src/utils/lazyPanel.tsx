import React from 'react';
import { LazyLoader, SceneComponentProps, SceneObject, SceneObjectBase, SceneObjectState } from '@grafana/scenes';

interface LazyPanelState extends SceneObjectState {
    body: SceneObject;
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
 */
export class LazyPanel extends SceneObjectBase<LazyPanelState> {
    static Component = ({ model }: SceneComponentProps<LazyPanel>) => {
        const { body, key } = model.useState();
        return (
            <LazyLoader key={key ?? ''} style={{ width: '100%', height: '100%' }}>
                <body.Component model={body} />
            </LazyLoader>
        );
    };
}
