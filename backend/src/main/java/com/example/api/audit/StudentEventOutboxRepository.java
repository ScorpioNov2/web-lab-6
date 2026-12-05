package com.example.api.audit;

import java.util.List;

import org.jooq.Field;
import org.jooq.Record;
import org.jooq.Table;
import org.jooq.impl.DSL;
import org.springframework.context.annotation.DependsOn;
import org.springframework.stereotype.Repository;

@Repository
@DependsOn("flyway")
public class StudentEventOutboxRepository {
    private static final Table<Record> OUTBOX = DSL.table("student_event_outbox");
    private static final Field<String> EVENT_ID = DSL.field("event_id", String.class);
    private static final Field<String> OCCURRED_AT = DSL.field("occurred_at", String.class);
    private static final Field<String> ACTOR = DSL.field("actor", String.class);
    private static final Field<String> EVENT_TYPE = DSL.field("event_type", String.class);
    private static final Field<String> STUDENT_ID = DSL.field("student_id", String.class);
    private static final Field<String> PAYLOAD = DSL.field("payload", String.class);
    private static final Field<Integer> ATTEMPTS = DSL.field("attempts", Integer.class);
    private static final Field<Long> NEXT_ATTEMPT_AT_MS = DSL.field("next_attempt_at_ms", Long.class);
    private static final Field<String> DELIVERED_AT = DSL.field("delivered_at", String.class);

    private final org.jooq.DSLContext dsl;

    public StudentEventOutboxRepository(org.jooq.DSLContext dsl) {
        this.dsl = dsl;
    }

    public void insert(StudentAuditEvent event, String payload, long nextAttemptAtMs) {
        dsl.insertInto(OUTBOX)
                .columns(EVENT_ID, OCCURRED_AT, ACTOR, EVENT_TYPE, STUDENT_ID, PAYLOAD, NEXT_ATTEMPT_AT_MS)
                .values(
                        event.eventId(),
                        event.occurredAt(),
                        event.actor(),
                        event.eventType(),
                        event.studentId(),
                        payload,
                        nextAttemptAtMs)
                .execute();
    }

    public List<PendingStudentEvent> findPending(long nowMs, int limit) {
        return dsl.select(EVENT_ID, PAYLOAD, ATTEMPTS)
                .from(OUTBOX)
                .where(DELIVERED_AT.isNull().and(NEXT_ATTEMPT_AT_MS.le(nowMs)))
                .orderBy(OCCURRED_AT.asc(), EVENT_ID.asc())
                .limit(limit)
                .fetch(record -> new PendingStudentEvent(
                        record.get(EVENT_ID),
                        record.get(PAYLOAD),
                        record.get(ATTEMPTS)));
    }

    public long countEvents() {
        return dsl.selectCount().from(OUTBOX).fetchSingle(0, Long.class);
    }

    public void markDelivered(String eventId, String deliveredAt) {
        dsl.update(OUTBOX)
                .set(DELIVERED_AT, deliveredAt)
                .where(EVENT_ID.eq(eventId).and(DELIVERED_AT.isNull()))
                .execute();
    }

    public void recordFailedDelivery(String eventId, long nextAttemptAtMs) {
        dsl.update(OUTBOX)
                .set(ATTEMPTS, ATTEMPTS.add(1))
                .set(NEXT_ATTEMPT_AT_MS, nextAttemptAtMs)
                .where(EVENT_ID.eq(eventId).and(DELIVERED_AT.isNull()))
                .execute();
    }

    public record PendingStudentEvent(String eventId, String payload, int attempts) {
    }
}
