import { DatabaseSync } from "node:sqlite";

// Column names are a contract with later milestones: they add tables, never rename.
const SCHEMA = `
create table if not exists conversations(
  id text primary key, session_id text, conversation_key text not null, client text not null, client_version text,
  project text, bound_model text, bound_at text, first_at text not null, last_at text not null,
  request_count integer not null default 0, turn_count integer not null default 0,
  reflected_through integer not null default 0, reflecting_since text, last_failure text);
create table if not exists requests(
  id text primary key, conversation_id text not null references conversations(id), seq integer not null,
  at text not null, endpoint text not null, origin text not null default 'client', purpose text,
  requested_model text not null, served_model text not null, served_provider text not null, stream integer not null,
  request_json text, response_json text, delta_json text,
  usage_input integer, usage_output integer, cache_read integer, cache_write integer, cost_usd real,
  first_byte_ms integer, duration_ms integer not null, stop_reason text, turn_id text, switched_from text,
  compare_group text, error_json text, unique(conversation_id, seq));
create table if not exists turns(
  id text primary key, conversation_id text not null references conversations(id), idx integer not null,
  started_seq integer not null, ended_seq integer, prompt_text text, status text not null check (status in ('open','completed','abandoned')));
create table if not exists tool_calls(
  request_id text not null references requests(id), tool_use_id text not null, name text not null, arguments_json text,
  result_request_id text references requests(id), result_text text, primary key(request_id, tool_use_id));
create table if not exists memories(
  id text primary key,
  kind text not null check (kind in ('fact','preference','procedure','contact')),
  project text,
  title text not null, content text not null,
  state text not null default 'active' check (state in ('active','scheduled','superseded')),
  valid_from text not null, superseded_by text references memories(id),
  confidence integer not null check (confidence between 0 and 100),
  source_conversation_id text, recorded_by text, embedding blob,
  created_at text not null, updated_at text not null, last_reviewed_at text);
create index if not exists memories_project_state on memories(project, state);
create virtual table if not exists memories_fts using fts5(title, content, content='memories', content_rowid='rowid');
create trigger if not exists memories_ai after insert on memories begin
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
create trigger if not exists memories_ad after delete on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
end;
create trigger if not exists memories_au after update of title, content on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
create table if not exists memory_audit(
  id text primary key, memory_id text not null, action text not null, reason text,
  before_json text, after_json text, at text not null);
create table if not exists context_blocks(
  conversation_id text not null references conversations(id), turn_key text not null,
  block text not null, item_ids text not null, created_at text not null,
  primary key (conversation_id, turn_key));
create table if not exists reflection_runs(
  id text primary key, conversation_id text not null references conversations(id), at text not null,
  from_turn integer not null, to_turn integer not null, turns integer not null,
  memories_returned integer not null, saved integer not null, unchanged integer not null, failed integer not null,
  parse_ok integer not null, attempts integer not null,
  failure text check (failure in ('parse','save','call')),
  model text not null, usage_input integer, usage_output integer, ms integer not null);
create index if not exists reflection_runs_conv on reflection_runs(conversation_id, from_turn);
create table if not exists memory_saves(
  source_conversation_id text not null, idempotency_key text not null,
  memory_id text not null, outcome text not null, at text not null,
  primary key (source_conversation_id, idempotency_key));
`;

/** Opens (or creates) the SQLite file and its schema. ":memory:" works. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("pragma busy_timeout = 5000"); // a concurrent writer (serve, cost, the cli) waits instead of failing at once
  db.exec(SCHEMA);
  return db;
}
