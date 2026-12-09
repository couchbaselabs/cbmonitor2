import React from 'react';
import { act, render } from '@testing-library/react';
import { LazyLoader, SceneObjectBase, SceneObjectState, SceneQueryRunner } from '@grafana/scenes';

import { LazyPanel } from './lazyPanel';

class Body extends SceneObjectBase<SceneObjectState> {
    static Component = () => React.createElement('span', null, 'panel');
}

function scrollAllIntoView() {
    act(() => {
        for (const callback of Object.values(LazyLoader.callbacks)) {
            callback({ isIntersecting: true } as IntersectionObserverEntry);
        }
    });
}

function scrollAllOutOfView() {
    act(() => {
        for (const callback of Object.values(LazyLoader.callbacks)) {
            callback({ isIntersecting: false } as IntersectionObserverEntry);
        }
    });
}

describe('LazyPanel', () => {
    it('does not mount or activate its body until it is in view', () => {
        const body = new Body({});
        const lazy = new LazyPanel({ key: 'p1', body });

        const { queryByText } = render(React.createElement(lazy.Component, { model: lazy }));

        expect(queryByText('panel')).toBeNull();
        expect(body.isActive).toBe(false);

        scrollAllIntoView();

        expect(queryByText('panel')).not.toBeNull();
        expect(body.isActive).toBe(true);
    });

    it('runs the body\'s queries only once it is in view', () => {
        const runQueries = jest.spyOn(SceneQueryRunner.prototype, 'runQueries').mockImplementation(() => {});
        const $data = new SceneQueryRunner({ datasource: { uid: 'prom' }, queries: [{ refId: 'A' }] });
        const lazy = new LazyPanel({ key: 'p3', body: new Body({ $data }) });

        render(React.createElement(lazy.Component, { model: lazy }));
        expect(runQueries).not.toHaveBeenCalled();

        scrollAllIntoView();
        expect(runQueries).toHaveBeenCalledTimes(1);
        runQueries.mockRestore();
    });

    it('keeps its body mounted after scrolling out of view', () => {
        const body = new Body({});
        const lazy = new LazyPanel({ key: 'p2', body });

        const { queryByText } = render(React.createElement(lazy.Component, { model: lazy }));
        scrollAllIntoView();
        scrollAllOutOfView();

        expect(queryByText('panel')).not.toBeNull();
        expect(body.isActive).toBe(true);
    });
});
