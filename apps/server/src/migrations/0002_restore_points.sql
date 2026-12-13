-- Snapshots kept so a document can be brought back to them. The object is documents/<id>/snapshots/<version>.bin,
-- the same key the live snapshot uses: a restore point's object is not deleted when a newer snapshot replaces it.
create table if not exists document_restore_points (
  document_id text not null references documents (id) on delete cascade,
  version bigint not null,
  created_at timestamptz not null default now(),
  primary key (document_id, version)
);

-- What was done to a document outside normal editing, such as a restore, and who asked for it.
create table if not exists document_audit (
  id bigint generated always as identity primary key,
  document_id text not null references documents (id) on delete cascade,
  action text not null,
  detail jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists document_audit_document_id_id on document_audit (document_id, id);
