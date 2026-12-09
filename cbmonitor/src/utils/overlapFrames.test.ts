import { DataFrame, FieldType, QueryResultMetaNotice } from '@grafana/data';
import { lastValueFrom, of } from 'rxjs';

import { OVERLAP_X_FIELD, frameNotices, overlapTransform, withOverlapAxis } from './overlapFrames';

const dropped: QueryResultMetaNotice = { severity: 'warning', text: 'snapshot b: upstream returned HTTP 429' };

function frame(names: string[], notices?: QueryResultMetaNotice[]): DataFrame {
    return {
        fields: names.map((name) => ({ name, type: FieldType.number, config: {}, values: [1, 2] })),
        length: 2,
        meta: notices ? { notices } : undefined,
    };
}

describe('frameNotices', () => {
    it('collects each notice once across frames', () => {
        const other: QueryResultMetaNotice = { severity: 'info', text: 'partial data' };
        expect(frameNotices([frame(['Time'], [dropped]), frame(['Time'], [dropped, other]), frame(['Time'])]))
            .toEqual([dropped, other]);
    });
});

describe('withOverlapAxis', () => {
    it('leaves frames with the x field as they are', () => {
        const joined = frame(['Time', OVERLAP_X_FIELD, 'a']);
        expect(withOverlapAxis([joined], [])).toEqual([joined]);
    });

    it('replaces frames without the x field by an empty x axis', () => {
        const [out, ...rest] = withOverlapAxis([frame(['Value'])], []);
        expect(rest).toHaveLength(0);
        expect(out.length).toBe(0);
        expect(out.fields.map((f) => f.name)).toEqual([OVERLAP_X_FIELD]);
        expect(out.fields[0].values).toEqual([]);
    });

    it('gives an empty x axis when there are no frames', () => {
        const out = withOverlapAxis([], []);
        expect(out).toHaveLength(1);
        expect(out[0].fields.map((f) => f.name)).toEqual([OVERLAP_X_FIELD]);
    });

    it('puts the notices back on the first frame without repeating any', () => {
        const joined = frame(['Time', OVERLAP_X_FIELD, 'a'], [dropped]);
        const out = withOverlapAxis([joined], [dropped]);
        expect(out[0].meta?.notices).toEqual([dropped]);
    });

    it('keeps the notices on an empty result', () => {
        const out = withOverlapAxis([], [dropped]);
        expect(out[0].meta?.notices).toEqual([dropped]);
    });
});

describe('overlapTransform', () => {
    it('carries the source notices through the transformations', async () => {
        const source = [frame(['Time', OVERLAP_X_FIELD, 'a'], [dropped])];
        const out = await lastValueFrom(of(source).pipe(overlapTransform([])({ interpolate: (v) => v })));
        expect(out[0].meta?.notices).toEqual([dropped]);
    });

    it('turns a result with no series into an empty x axis', async () => {
        const source: DataFrame[] = [{ fields: [], length: 0, meta: { notices: [dropped] } }];
        const out = await lastValueFrom(of(source).pipe(overlapTransform([])({ interpolate: (v) => v })));
        expect(out).toHaveLength(1);
        expect(out[0].fields.map((f) => f.name)).toEqual([OVERLAP_X_FIELD]);
        expect(out[0].meta?.notices).toEqual([dropped]);
    });
});
