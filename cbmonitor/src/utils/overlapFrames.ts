import {
    CustomTransformOperator,
    DataFrame,
    DataTransformerConfig,
    FieldType,
    QueryResultMetaNotice,
    transformDataFrame,
} from '@grafana/data';
import { map, switchMap } from 'rxjs';

/** The x field the overlap panels plot against: seconds from each snapshot's start. */
export const OVERLAP_X_FIELD = 'TimeSeconds';

/**
 * The notices on the frames, each once. The Prometheus datasource puts a
 * response's warnings (the gateway's dropped comparison legs) on every frame.
 */
export function frameNotices(frames: DataFrame[]): QueryResultMetaNotice[] {
    return uniqueNotices(frames.flatMap((frame) => frame.meta?.notices ?? []));
}

function uniqueNotices(notices: QueryResultMetaNotice[]): QueryResultMetaNotice[] {
    const seen = new Set<string>();
    return notices.filter((notice) => {
        const key = `${notice.severity}:${notice.text}`;
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

/**
 * Prepares transformed overlap frames for the trend panel. Frames without the
 * x field (a query with no series has no Time field to derive it from) become
 * one empty frame holding only the x field, which the trend panel shows as
 * "No data" rather than "Unable to find field". The notices are put back on
 * the first frame, since joining frames drops their meta.
 */
export function withOverlapAxis(frames: DataFrame[], notices: QueryResultMetaNotice[]): DataFrame[] {
    let out = frames.filter((frame) => frame.fields.some((field) => field.name === OVERLAP_X_FIELD));
    if (out.length === 0) {
        out = [{
            fields: [{ name: OVERLAP_X_FIELD, type: FieldType.number, config: {}, values: [] }],
            length: 0,
        }];
    }
    if (notices.length === 0) {
        return out;
    }
    const [first, ...rest] = out;
    const merged = uniqueNotices([...(first.meta?.notices ?? []), ...notices]);
    return [{ ...first, meta: { ...first.meta, notices: merged } }, ...rest];
}

/**
 * Runs the overlap transformations as one step, keeping the source frames'
 * notices and falling back to an empty x axis (see withOverlapAxis).
 */
export function overlapTransform(transformations: DataTransformerConfig[]): CustomTransformOperator {
    return (ctx) => (source) => source.pipe(
        switchMap((frames) => transformDataFrame(transformations, frames, ctx).pipe(
            map((out) => withOverlapAxis(out, frameNotices(frames))),
        )),
    );
}
