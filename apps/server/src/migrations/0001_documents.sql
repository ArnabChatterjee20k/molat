-- Document metadata, and the Yjs updates appended since each document's latest snapshot.
create table if not exists documents (
  id text primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Version of the latest snapshot object (documents/<id>/snapshots/<version>.bin); null before the first.
  snapshot_version integer,
  -- The last document_updates.id the latest snapshot includes; 0 before the first snapshot.
  snapshot_through_update bigint not null default 0
);

create table if not exists document_updates (
  id bigint generated always as identity primary key,
  document_id text not null references documents (id) on delete cascade,
  payload bytea not null,
  created_at timestamptz not null default now()
);

create index if not exists document_updates_document_id_id on document_updates (document_id, id);
