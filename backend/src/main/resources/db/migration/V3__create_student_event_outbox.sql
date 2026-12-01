CREATE TABLE student_event_outbox (
    event_id TEXT PRIMARY KEY NOT NULL,
    occurred_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN (
        'STUDENT_CREATED',
        'STUDENT_UPDATED',
        'STUDENT_DELETED'
    )),
    student_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at_ms INTEGER NOT NULL,
    delivered_at TEXT
);

CREATE INDEX idx_student_event_outbox_pending
    ON student_event_outbox (delivered_at, next_attempt_at_ms, occurred_at);
