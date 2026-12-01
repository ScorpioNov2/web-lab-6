package com.example.api.audit;

import com.example.api.service.domain.student.StudentRecord;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.ObjectMapper;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;

import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;

@Service
public class StudentAuditOutboxService {
    private final StudentEventOutboxRepository repository;
    private final ObjectMapper objectMapper;

    public StudentAuditOutboxService(StudentEventOutboxRepository repository, ObjectMapper objectMapper) {
        this.repository = repository;
        this.objectMapper = objectMapper;
    }

    public void recordCreated(StudentRecord student) {
        record("STUDENT_CREATED", student.isuId(), Map.of("after", StudentAuditSnapshot.from(student)));
    }

    public void recordUpdated(StudentRecord before, StudentRecord after) {
        record("STUDENT_UPDATED", after.isuId(), Map.of(
                "before", StudentAuditSnapshot.from(before),
                "after", StudentAuditSnapshot.from(after)));
    }

    public void recordDeleted(StudentRecord student) {
        record("STUDENT_DELETED", student.isuId(), Map.of("before", StudentAuditSnapshot.from(student)));
    }

    private void record(String eventType, long studentId, Map<String, StudentAuditSnapshot> details) {
        String actor = authenticatedActor();
        Instant occurredAt = Instant.now();
        StudentAuditEvent event = new StudentAuditEvent(
                UUID.randomUUID().toString(),
                occurredAt.toString(),
                actor,
                eventType,
                Long.toString(studentId),
                details);
        try {
            repository.insert(event, objectMapper.writeValueAsString(event), occurredAt.toEpochMilli());
        } catch (JacksonException exception) {
            throw new IllegalStateException("Could not serialize student audit event", exception);
        }
    }

    private String authenticatedActor() {
        Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
        if (authentication == null
                || !authentication.isAuthenticated()
                || authentication instanceof AnonymousAuthenticationToken
                || authentication.getName() == null
                || authentication.getName().isBlank()) {
            throw new IllegalStateException("An authenticated actor is required for student audit events");
        }
        return authentication.getName();
    }
}
