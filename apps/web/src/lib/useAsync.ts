import { useCallback, useEffect, useRef, useState } from 'react';

export type AsyncState<T> = { status: 'loading'; data?: T; error?: undefined } | { status: 'ok'; data: T; error?: undefined } | { status: 'error'; data?: T; error: unknown };

/** Runs `fn` when `deps` change; `reload` runs it again and keeps the last data while loading. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): AsyncState<T> & { reload: () => void } {
    const [state, setState] = useState<AsyncState<T>>({ status: 'loading' });
    const [tick, setTick] = useState(0);
    const fnRef = useRef(fn);
    fnRef.current = fn;
    useEffect(() => {
        let live = true;
        setState((s) => ({ status: 'loading', data: s.data }));
        fnRef.current().then(
            (data) => live && setState({ status: 'ok', data }),
            (error: unknown) => live && setState((s) => ({ status: 'error', error, data: s.data })),
        );
        return () => {
            live = false;
        };
    }, [...deps, tick]);
    const reload = useCallback(() => setTick((t) => t + 1), []);
    return { ...state, reload };
}
