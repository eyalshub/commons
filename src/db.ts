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
`;

/** Opens (or creates) the SQLite file and its schema. ":memory:" works. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  return db;
}
