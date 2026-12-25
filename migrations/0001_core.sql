CREATE TABLE records (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
 rev INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL CHECK(json_valid(data)), created INTEGER NOT NULL
);
CREATE INDEX by_project ON records(scope,kind,created);
CREATE INDEX by_kind ON records(kind,created);
CREATE INDEX by_digest ON records(json_extract(data,'$.digest')) WHERE kind='identity';
CREATE TABLE guard(ok INTEGER NOT NULL CHECK(ok=1));
CREATE TABLE sessions (digest TEXT PRIMARY KEY, identity TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE transactions (digest TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
