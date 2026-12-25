CREATE UNIQUE INDEX active_subject ON records(json_extract(data,'$.subject'),scope)
 WHERE kind='identity' AND json_extract(data,'$.subject') IS NOT NULL AND json_extract(data,'$.revoked') IS NULL;
CREATE INDEX active_jobs ON records(scope,created) WHERE kind='job' AND json_extract(data,'$.state') IN ('queued','running');
CREATE INDEX arena_jobs ON records(json_extract(data,'$.arena'),created) WHERE kind='job';
