-- Document metadata, and the Yjs updates appended since each document's latest snapshot.
create table if not exists documents (
  id text primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The live snapshot object is documents/<id>/snapshots/<snapshot_version>.bin; null before the first.
  -- Only this pointer makes a snapshot live: an object it doesn't name is left over from a failed attempt.
  snapshot_version bigint
);

-- Every compaction attempt takes a new number, so an attempt never reuses another attempt's object key.
create sequence if not exists document_snapshot_versions;

-- Rows not yet folded into the document's snapshot. Compaction deletes exactly the rows it merged.
create table if not exists document_updates (
  id bigint generated always as identity primary key,
  document_id text not null references documents (id) on delete cascade,
  payload bytea not null,
  created_at timestamptz not null default now()
);

create index if not exists document_updates_document_id_id on document_updates (document_id, id);
