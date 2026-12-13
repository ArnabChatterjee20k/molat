/** Counters the server keeps since start. Gauges (rooms, connections) are read live when rendering. */
export interface Metrics {
  updatesReceived: number;
  updateBytesReceived: number;
  updatesPersisted: number;
  persistFailures: number;
  snapshotsWritten: number;
  connectionsRefused: number;
  messagesRejected: Map<string, number>;
  /** Connections that sent their token as ?token=, which is deprecated. */
  queryTokenConnections: number;
  /** Open connections closed because re-authorization refused them. */
  authorizationsRevoked: number;
  /** Re-authorizations that threw; the connection was kept. */
  reauthorizeFailures: number;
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
    queryTokenConnections: 0,
    authorizationsRevoked: 0,
    reauthorizeFailures: 0,
  };
}

export function countRejection(metrics: Metrics, reason: string): void {
  metrics.messagesRejected.set(reason, (metrics.messagesRejected.get(reason) ?? 0) + 1);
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
  add("molat_query_token_connections_total", "counter", "Connections that sent the token in the URL (deprecated).", metrics.queryTokenConnections);
  add("molat_authorizations_revoked_total", "counter", "Open connections closed because re-authorization refused them.", metrics.authorizationsRevoked);
  add("molat_reauthorize_failures_total", "counter", "Re-authorizations that failed; the connection was kept.", metrics.reauthorizeFailures);
  lines.push("# HELP molat_messages_rejected_total Client messages refused, by reason.", "# TYPE molat_messages_rejected_total counter");
  for (const [reason, count] of metrics.messagesRejected) {
    lines.push(`molat_messages_rejected_total{reason="${reason}"} ${count}`);
  }
  return lines.join("\n") + "\n";
}
