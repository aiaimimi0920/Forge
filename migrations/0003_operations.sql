CREATE TABLE quotas (principal TEXT NOT NULL, window INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY (principal,window));
CREATE INDEX quota_expiry ON quotas(window);
CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, operation TEXT NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL);
CREATE INDEX audit_project ON audit(scope,seq);
