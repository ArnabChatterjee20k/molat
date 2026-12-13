-- A row written while its update was waiting for state the room lacked. Snapshots never fold such rows in and never
-- delete them: the room that loads the document checks each one again, and settles it once it is applied or dropped.
alter table document_updates add column if not exists is_waiting boolean not null default false;
