import { ts } from './units.js';

// The API server keeps events for an hour (--event-ttl). The dashboard folds
// every LIST into its own store, keyed by event uid, so the Events tab can
// show EVENTS_HISTORY_HOURS of them. Lost on restart, like the rest of the
// in-memory history.

export function normalizeEvent(e) {
  const io = e.involvedObject ?? e.regarding ?? {};
  // core/v1 events carry count/first/lastTimestamp; events created through
  // events.k8s.io only have eventTime + series.
  const last = ts(e.series?.lastObservedTime) ?? ts(e.lastTimestamp) ?? ts(e.eventTime) ?? ts(e.metadata?.creationTimestamp);
  const first = ts(e.firstTimestamp) ?? ts(e.eventTime) ?? last;
  return {
    uid: e.metadata?.uid ?? `${e.metadata?.namespace}/${e.metadata?.name}`,
    type: e.type ?? 'Normal',
    reason: e.reason ?? '',
    message: (e.message ?? e.note ?? '').trim(),
    namespace: io.namespace ?? e.metadata?.namespace ?? '',
    kind: io.kind ?? '',
    name: io.name ?? '',
    count: e.series?.count ?? e.count ?? 1,
    first,
    last,
    source: e.source?.component ?? e.reportingComponent ?? e.reportingController ?? '',
    // The node that reported it (kubelet): ties evictions and OOM kills to a node.
    host: e.source?.host ?? e.deprecatedSource?.host ?? (e.reportingController === 'kubelet' ? e.reportingInstance : null) ?? null,
  };
}

export function createEventStore({ retentionHours = 6, max = 5000 } = {}) {
  const byUid = new Map();

  return {
    ingest(list, now = Date.now()) {
      for (const raw of list?.items ?? []) {
        const e = normalizeEvent(raw);
        const prev = byUid.get(e.uid);
        // Keep the earliest first-seen we know; the API server may have
        // dropped and re-created a series.
        if (prev && prev.first != null && (e.first == null || prev.first < e.first)) e.first = prev.first;
        byUid.set(e.uid, e);
      }
      this.prune(now);
    },
    prune(now = Date.now()) {
      const cutoff = now - retentionHours * 3600_000;
      for (const [k, e] of byUid) if ((e.last ?? 0) < cutoff) byUid.delete(k);
      if (byUid.size > max) {
        const sorted = [...byUid.values()].sort((a, b) => (a.last ?? 0) - (b.last ?? 0));
        for (const e of sorted.slice(0, byUid.size - max)) byUid.delete(e.uid);
      }
    },
    /** Newest first. */
    list({ since = 0, type } = {}) {
      return [...byUid.values()].filter((e) => (e.last ?? 0) >= since && (!type || e.type === type)).sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
    },
    get size() {
      return byUid.size;
    },
    retentionHours,
  };
}
