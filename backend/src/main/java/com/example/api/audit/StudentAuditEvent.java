package com.example.api.audit;

import java.util.Map;

public record StudentAuditEvent(
        String eventId,
        String occurredAt,
        String actor,
        String eventType,
        String studentId,
        Map<String, StudentAuditSnapshot> details) {
}
