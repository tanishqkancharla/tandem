CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);

-- Tandem's tables: tandemMigrations("sqlite"), 0001_clients
create table if not exists "tandem_migrations" ("name" varchar(255) primary key);
create table if not exists "tandem_clients" ("client_id" varchar(255) primary key, "last_mutation_id" bigint not null, "updated_at" bigint not null);
insert into tandem_migrations (name) select '0001_clients' where not exists (select 1 from tandem_migrations where name = '0001_clients');
