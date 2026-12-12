/** Counters the server keeps since start. Gauges (rooms, connections) are read live when rendering. */
export interface Metrics {
  updatesReceived: number;
  updateBytesReceived: number;
  updatesPersisted: number;
  persistFailures: number;
  snapshotsWritten: number;
  connectionsRefused: number;
  messagesRejected: Map<string, number>;
  /** Times each limit closed a client: document-size, messages, bytes, connections-per-actor. */
  limitsHit: Map<string, number>;
  /** Full encodes of a document near its size limit, to replace the tracked size with an exact one. */
  documentMeasures: number;
  /** Sync step 2 replies encoded from a document (the rest come from a room's cache). */
  syncReplyEncodes: number;
}

export function createMetrics(): Metrics {
  return {
    updatesReceived: 0,
    updateBytesReceived: 0,
    updatesPersisted: 0,
    persistFailures: 0,
    snapshotsWritten: 0,
    connectionsRefused: 0,
    messagesRejected: new Map(),
    limitsHit: new Map(),
    documentMeasures: 0,
    syncReplyEncodes: 0,
  };
}

export function countRejection(metrics: Metrics, reason: string): void {
  metrics.messagesRejected.set(reason, (metrics.messagesRejected.get(reason) ?? 0) + 1);
}

export function countLimitHit(metrics: Metrics, limit: string): void {
  metrics.limitsHit.set(limit, (metrics.limitsHit.get(limit) ?? 0) + 1);
}

/** Renders the Prometheus text exposition format. */
export function renderMetrics(metrics: Metrics, live: { rooms: number; connections: number }): string {
  const lines: string[] = [];
  const add = (name: string, type: "gauge" | "counter", help: string, value: number) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
  };
  add("molat_rooms", "gauge", "Documents loaded in memory.", live.rooms);
  add("molat_connections", "gauge", "Open WebSocket connections.", live.connections);
  add("molat_updates_received_total", "counter", "Document changes applied from clients.", metrics.updatesReceived);
  add("molat_update_bytes_received_total", "counter", "Bytes of document updates applied from clients.", metrics.updateBytesReceived);
  add("molat_updates_persisted_total", "counter", "Update batches written to Postgres.", metrics.updatesPersisted);
  add("molat_persist_failures_total", "counter", "Failed update or snapshot writes.", metrics.persistFailures);
  add("molat_snapshots_written_total", "counter", "Snapshots written to object storage.", metrics.snapshotsWritten);
  add("molat_connections_refused_total", "counter", "WebSocket upgrades refused (auth, bad path, shutdown).", metrics.connectionsRefused);
  add("molat_sync_reply_encodes_total", "counter", "Sync step 2 replies encoded from a document rather than a room's cache.", metrics.syncReplyEncodes);
  add("molat_document_measures_total", "counter", "Full encodes of documents near their size limit.", metrics.documentMeasures);
  lines.push("# HELP molat_messages_rejected_total Client messages refused, by reason.", "# TYPE molat_messages_rejected_total counter");
  for (const [reason, count] of metrics.messagesRejected) {
    lines.push(`molat_messages_rejected_total{reason="${reason}"} ${count}`);
  }
  lines.push("# HELP molat_limits_hit_total Clients closed by a limit, by limit.", "# TYPE molat_limits_hit_total counter");
  for (const [limit, count] of metrics.limitsHit) {
    lines.push(`molat_limits_hit_total{limit="${limit}"} ${count}`);
  }
  return lines.join("\n") + "\n";
}
