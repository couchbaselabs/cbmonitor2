import React from 'react';
import { act, render } from '@testing-library/react';
import {
    LazyLoader,
    SceneFlexItem,
    SceneFlexLayout,
    SceneObjectBase,
    SceneObjectState,
    SceneQueryRunner,
    VizPanel,
} from '@grafana/scenes';
import { setPluginImportUtils } from '@grafana/runtime';

import { LazyPanel, keepDataActiveOnceSeen } from './lazyPanel';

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

describe('keepDataActiveOnceSeen', () => {
    let runQueries: jest.SpyInstance;
    beforeEach(() => {
        runQueries = jest.spyOn(SceneQueryRunner.prototype, 'runQueries').mockImplementation(() => {});
    });
    afterEach(() => runQueries.mockRestore());

    function renderItem(key: string, withBehaviour: boolean) {
        const $data = new SceneQueryRunner({ datasource: { uid: 'prom' }, queries: [{ refId: 'A' }] });
        const lazy = new LazyPanel({ key, body: new Body({ $data }) });
        const item = new SceneFlexItem({ body: lazy, $behaviors: withBehaviour ? [keepDataActiveOnceSeen(lazy)] : [] });
        const layout = new SceneFlexLayout({ children: [item] });
        const view = render(React.createElement(layout.Component, { model: layout }));
        return { $data, item, view };
    }

    it('leaves the data inactive until the panel is seen', () => {
        const { $data } = renderItem('k1', true);
        expect($data.isActive).toBe(false);
    });

    it('keeps the data active while the item hides its panel', () => {
        const { $data, item } = renderItem('k2', true);
        scrollAllIntoView();
        act(() => item.setState({ isHidden: true }));
        expect($data.isActive).toBe(true);
    });

    it('lets the data go when the item is unmounted', () => {
        const { $data, view } = renderItem('k3', true);
        scrollAllIntoView();
        view.unmount();
        expect($data.isActive).toBe(false);
    });
});

describe('keepDataActiveOnceSeen with a VizPanel', () => {
    beforeAll(() => {
        // The plugin never loads; the panel renders its loading state, which
        // still reports whether it is in view to its data.
        setPluginImportUtils({
            importPanelPlugin: () => new Promise(() => {}),
            getPanelPluginFromCache: () => undefined,
        });
    });

    it('queries a panel hidden while out of view when the time range changes', async () => {
        // A runner with no queries ends in _setNoDataState once it gets past
        // the in-view check, so each call is a query that was not skipped.
        const ran = jest.spyOn(SceneQueryRunner.prototype as any, '_setNoDataState');
        const $data = new SceneQueryRunner({ datasource: { uid: 'prom' }, queries: [] });
        const lazy = new LazyPanel({ key: 'v1', body: new VizPanel({ pluginId: 'timeseries', $data }) });
        const item = new SceneFlexItem({ body: lazy, $behaviors: [keepDataActiveOnceSeen(lazy)] });
        const layout = new SceneFlexLayout({ children: [item] });
        render(React.createElement(layout.Component, { model: layout }));

        scrollAllIntoView();
        scrollAllOutOfView();
        // Hide empty hides the panel after an empty result arrives out of view.
        act(() => item.setState({ isHidden: true }));
        ran.mockClear();

        await act(async () => $data.runQueries());
        expect(ran).toHaveBeenCalledTimes(1);
        ran.mockRestore();
    });
});
