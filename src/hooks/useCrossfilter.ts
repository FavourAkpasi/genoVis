import { useCallback, useEffect, useRef, useState } from 'react';

import { SLICE_PAGE_SIZE, SLICE_TARGET } from '@/components/modules/explorer/sliceConfig';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { downloadCsv } from '@/lib/csv';
import type { QueryParamsT } from '@/lib/endpoints';
import { captureError, failSpan, type SpanT, startSpan } from '@/lib/observability';
import type { DetailRowT } from '@/types/lapis';
import {
  type CrossfilterFilterT,
  type CrossfilterMessageT,
  type CrossfilterStateT,
  EMPTY_FILTER,
  type FacetKeyT,
} from '@/workers/crossfilter.types';

/** Rows requested around the visible range so small scrolls don't re-hit the worker. */
const WINDOW_PAD = 40;

/** Cap on a CSV export so a brushed 2M-row slice can't spawn a multi-GB blob. */
export const EXPORT_LIMIT = 100_000;

/** Quiet period before a search reaches the worker — each query is a full pass over up to 2M rows. */
export const SEARCH_DEBOUNCE_MS = 200;

interface WindowDataT {
  start: number;
  rows: DetailRowT[];
}

/**
 * Drives the crossfilter Web Worker that owns the large sample slice.
 *
 * The worker fetches + holds all rows off the main thread; this hook only:
 *  - kicks off the paged fetch whenever the server filters change,
 *  - dispatches the client-side filter (facet toggles immediately, search debounced),
 *  - and pulls the *visible window* of rows on demand (never the whole slice).
 *
 * To switch to the alternate TanStack ingestion path, stop sending `fetch` here
 * and feed `useSampleSliceInfinite`'s pages into the worker via `{ type: 'load' }`.
 */
export const useCrossfilter = (params: QueryParamsT) => {
  const paramsKey = JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const workerRef = useRef<Worker | null>(null);
  const windowRef = useRef<WindowDataT | null>(null);
  const pendingRef = useRef<{ start: number; end: number } | null>(null);
  // Times one slice fetch end-to-end (first request → last page held in the worker).
  const fetchSpanRef = useRef<SpanT | null>(null);

  const [state, setState] = useState<CrossfilterStateT | null>(null);
  const [windowData, setWindowData] = useState<WindowDataT | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CrossfilterFilterT>(EMPTY_FILTER);
  // Bumped on every state message so the table re-requests its window against the new result.
  const [version, setVersion] = useState(0);

  // Worker lifecycle: create once, terminate on unmount (imperative — needs an effect).
  useEffect(() => {
    const worker = new Worker(new URL('../workers/crossfilter.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data as CrossfilterMessageT;
      if (message.type === 'state') {
        const span = fetchSpanRef.current;
        if (span && message.state.done) {
          span.setAttribute('rows.loaded', message.state.loaded);
          span.end();
          fetchSpanRef.current = null;
        }
        setState(message.state);
        // The prior window indexes into the old result — drop it and re-request.
        windowRef.current = null;
        pendingRef.current = null;
        setWindowData(null);
        setVersion((value) => value + 1);
        return;
      }
      if (message.type === 'window') {
        const next = { start: message.start, rows: message.rows };
        windowRef.current = next;
        pendingRef.current = null;
        setWindowData(next);
        return;
      }
      if (message.type === 'export') {
        downloadCsv('genovis-samples.csv', message.csv);
        return;
      }
      if (fetchSpanRef.current) failSpan(fetchSpanRef.current);
      fetchSpanRef.current = null;
      captureError(new Error(message.message), { tags: { source: 'crossfilter-worker' } });
      setError(message.message);
    };
    // An uncaught exception inside the worker — without this the table would wait forever.
    worker.onerror = (event: ErrorEvent) => {
      captureError(event.error ?? new Error(event.message), { tags: { source: 'crossfilter-worker' } });
      setError(event.message || 'The data worker crashed');
    };
    workerRef.current = worker;
    return () => {
      fetchSpanRef.current?.end();
      fetchSpanRef.current = null;
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  // (Re)start the paged fetch whenever the server-side filters change.
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker) return;
    setState(null);
    setError(null);
    windowRef.current = null;
    pendingRef.current = null;
    setWindowData(null);
    // A superseded fetch is abandoned by the worker; close its span so it isn't left open.
    fetchSpanRef.current?.end();
    fetchSpanRef.current = startSpan('crossfilter.slice-fetch', 'worker.fetch', { 'rows.target': SLICE_TARGET });
    worker.postMessage({ type: 'fetch', params: paramsRef.current, target: SLICE_TARGET, pageSize: SLICE_PAGE_SIZE });
  }, [paramsKey]);

  // The input updates on every keystroke, but the worker only sees the search once typing pauses —
  // otherwise a burst of keystrokes queues one full pass per character. Clearing applies at once.
  const debouncedSearch = useDebouncedValue(filter.search, SEARCH_DEBOUNCE_MS);
  const workerSearch = filter.search.trim() === '' ? '' : debouncedSearch;

  // Dispatch the client-side filter on change.
  useEffect(() => {
    workerRef.current?.postMessage({ type: 'query', filter: { search: workerSearch, facets: filter.facets } });
  }, [workerSearch, filter.facets]);

  const setSearch = (search: string) => setFilter((prev) => ({ ...prev, search }));

  const toggleFacet = (key: FacetKeyT, value: string) =>
    setFilter((prev) => {
      const selected = prev.facets[key];
      const next = selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value];
      return { ...prev, facets: { ...prev.facets, [key]: next } };
    });

  const clear = () => setFilter(EMPTY_FILTER);

  /** Ask the worker for rows covering [first, last] if the current window doesn't already. */
  const ensureWindow = useCallback((first: number, last: number) => {
    const worker = workerRef.current;
    if (!worker) return;

    const loaded = windowRef.current;
    if (loaded && first >= loaded.start && last < loaded.start + loaded.rows.length) return;

    const desiredStart = Math.max(0, first - WINDOW_PAD);
    const desiredEnd = last + WINDOW_PAD;
    const pending = pendingRef.current;
    if (pending && desiredStart >= pending.start && desiredEnd <= pending.end) return;

    pendingRef.current = { start: desiredStart, end: desiredEnd };
    worker.postMessage({ type: 'window', start: desiredStart, count: desiredEnd - desiredStart });
  }, []);

  const exportCsv = useCallback(() => {
    workerRef.current?.postMessage({ type: 'export', limit: EXPORT_LIMIT });
  }, []);

  const getRow = (index: number): DetailRowT | undefined => {
    if (!windowData) return undefined;
    if (index < windowData.start || index >= windowData.start + windowData.rows.length) return undefined;
    return windowData.rows[index - windowData.start];
  };

  const isActive =
    filter.search.trim() !== '' ||
    filter.facets.pangoLineage.length > 0 ||
    filter.facets.country.length > 0 ||
    filter.facets.host.length > 0;

  return {
    filter,
    isActive,
    matched: state?.matched ?? 0,
    loaded: state?.loaded ?? 0,
    done: state?.done ?? false,
    facets: state?.facets ?? null,
    hasState: state !== null,
    error,
    version,
    setSearch,
    toggleFacet,
    clear,
    ensureWindow,
    exportCsv,
    getRow,
  };
};
