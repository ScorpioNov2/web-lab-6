package com.example.api.audit;

import tools.jackson.core.JacksonException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class StudentEventOutboxDispatcher {
    private static final Logger LOGGER = LoggerFactory.getLogger(StudentEventOutboxDispatcher.class);
    private static final int MAX_BATCH_SIZE = 100;
    private static final long MAX_BACKOFF_MS = 60_000;

    private final StudentEventOutboxRepository repository;
    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private final URI endpoint;
    private final String internalToken;
    private final int batchSize;
    private final long requestTimeoutMs;
    private final boolean enabled;
    private final AtomicBoolean dispatching = new AtomicBoolean();

    public StudentEventOutboxDispatcher(
            StudentEventOutboxRepository repository,
            ObjectMapper objectMapper,
            @Value("${lab6.audit.delivery.endpoint:http://node-backend:3001/internal/audit/events}") String endpoint,
            @Value("${lab6.audit.delivery.internal-token}") String internalToken,
            @Value("${lab6.audit.delivery.connect-timeout-ms:2000}") long connectTimeoutMs,
            @Value("${lab6.audit.delivery.request-timeout-ms:5000}") long requestTimeoutMs,
            @Value("${lab6.audit.delivery.batch-size:25}") int batchSize,
            @Value("${lab6.audit.delivery.enabled:true}") boolean enabled) {
        if (internalToken == null || internalToken.getBytes(java.nio.charset.StandardCharsets.UTF_8).length < 32) {
            throw new IllegalStateException("LAB6_INTERNAL_TOKEN must contain at least 32 bytes");
        }
        if (connectTimeoutMs < 1 || requestTimeoutMs < 1 || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
            throw new IllegalStateException("Invalid student audit delivery configuration");
        }
        this.repository = repository;
        this.objectMapper = objectMapper;
        this.endpoint = URI.create(endpoint);
        this.internalToken = internalToken;
        this.requestTimeoutMs = requestTimeoutMs;
        this.batchSize = batchSize;
        this.enabled = enabled;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(connectTimeoutMs))
                .build();
    }

    @Scheduled(fixedDelayString = "${lab6.audit.delivery.interval-ms:1000}")
    public void dispatchScheduledEvents() {
        if (enabled) {
            dispatchPendingEvents();
        }
    }

    public void dispatchPendingEvents() {
        if (!dispatching.compareAndSet(false, true)) {
            return;
        }

        try {
            for (StudentEventOutboxRepository.PendingStudentEvent event
                    : repository.findPending(System.currentTimeMillis(), batchSize)) {
                deliver(event);
            }
        } catch (RuntimeException exception) {
            LOGGER.error("Student audit outbox dispatch cycle failed", exception);
        } finally {
            dispatching.set(false);
        }
    }

    private void deliver(StudentEventOutboxRepository.PendingStudentEvent event) {
        try {
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofMillis(requestTimeoutMs))
                    .header("Authorization", "Bearer " + internalToken)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(event.payload()))
                    .build();
            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (!isDurableAcknowledgement(response, event.eventId())) {
                recordFailure(event);
                return;
            }
            repository.markDelivered(event.eventId(), Instant.now().toString());
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            recordFailure(event);
        } catch (IOException | RuntimeException exception) {
            recordFailure(event);
        }
    }

    private boolean isDurableAcknowledgement(HttpResponse<String> response, String eventId) {
        if (response.statusCode() != 200 && response.statusCode() != 201) {
            return false;
        }
        try {
            Map<String, Object> acknowledgement = objectMapper.readValue(
                    response.body(), new TypeReference<Map<String, Object>>() {});
            return "accepted".equals(acknowledgement.get("status"))
                    && eventId.equals(acknowledgement.get("eventId"));
        } catch (JacksonException exception) {
            return false;
        }
    }

    private void recordFailure(StudentEventOutboxRepository.PendingStudentEvent event) {
        int nextAttempt = event.attempts() + 1;
        long backoffMs = Math.min(MAX_BACKOFF_MS, 1_000L << Math.min(event.attempts(), 6));
        repository.recordFailedDelivery(event.eventId(), System.currentTimeMillis() + backoffMs);
        LOGGER.warn("Student audit event {} delivery failed; retry {} scheduled", event.eventId(), nextAttempt);
    }
}
