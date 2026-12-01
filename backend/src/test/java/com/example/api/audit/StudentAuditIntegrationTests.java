package com.example.api.audit;

import com.example.api.dto.request.StudentCreateRequest;
import com.example.api.dto.request.StudentPatchRequest;
import com.example.api.exception.ApiException;
import com.example.api.service.StudentService;
import com.sun.net.httpserver.HttpServer;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.jooq.DSLContext;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@SpringBootTest(properties = {
        "DB_URL=jdbc:sqlite:target/student-audit-integration-test.db",
        "JWT_SECRET=isolated-audit-test-signing-secret-not-for-production",
        "ADMIN_USERNAME=audit-test-admin",
        "ADMIN_EMAIL=audit-test-admin@example.test",
        "ADMIN_PASSWORD=audit-test-only-password-hash",
        "ADMIN_FULL_NAME=Audit Test Administrator",
        "ADMIN_ROLE=ADMIN",
        "LAB6_INTERNAL_TOKEN=isolated-audit-test-service-token-000000000000000000",
        "LAB6_AUDIT_DELIVERY_ENABLED=false",
        "LAB6_AUDIT_DELIVERY_INTERVAL_MS=3600000"
})
class StudentAuditIntegrationTests {
    private static final String SERVICE_TOKEN =
            "isolated-audit-test-service-token-000000000000000000";
    private static final AtomicBoolean NODE_AVAILABLE = new AtomicBoolean(true);
    private static final List<String> RECEIVED_EVENT_IDS = new CopyOnWriteArrayList<>();
    private static final AtomicBoolean AUTHORIZATION_HEADER_VALID = new AtomicBoolean(true);
    private static final Pattern EVENT_ID_PATTERN = Pattern.compile("\"eventId\"\\s*:\\s*\"([^\"]+)\"");
    private static final HttpServer NODE_SERVER = createNodeServer();

    @Autowired
    private StudentService studentService;

    @Autowired
    private StudentEventOutboxDispatcher dispatcher;

    @Autowired
    private DSLContext dsl;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private PlatformTransactionManager transactionManager;

    @DynamicPropertySource
    static void auditDeliveryProperties(DynamicPropertyRegistry registry) {
        registry.add("lab6.audit.delivery.endpoint", () -> "http://127.0.0.1:"
                + NODE_SERVER.getAddress().getPort() + "/internal/audit/events");
        registry.add("lab6.audit.delivery.internal-token", () -> SERVICE_TOKEN);
    }

    @BeforeEach
    void setUp() {
        dsl.execute("DELETE FROM student_event_outbox");
        dsl.execute("DELETE FROM students");
        NODE_AVAILABLE.set(true);
        AUTHORIZATION_HEADER_VALID.set(true);
        RECEIVED_EVENT_IDS.clear();
        SecurityContextHolder.getContext().setAuthentication(
                new UsernamePasswordAuthenticationToken(
                        "integration-admin",
                        null,
                        List.of(new SimpleGrantedAuthority("ADMIN"))));
    }

    @AfterEach
    void clearAuthentication() {
        SecurityContextHolder.clearContext();
    }

    @AfterAll
    static void stopNodeServer() {
        NODE_SERVER.stop(0);
    }

    @Test
    void successfulCreateUpdateAndDeleteMutationsRecordTrustedEvents() throws Exception {
        studentService.create(createStudent(12345, "Original Student"));
        studentService.patch(12345, new StudentPatchRequest(
                "Updated Student", null, 54321L, null, null, null, null, null));
        studentService.delete(54321);

        List<String> payloads = dsl.fetch("SELECT payload FROM student_event_outbox ORDER BY rowid")
                .getValues(0, String.class);
        assertEquals(3, payloads.size());

        JsonNode created = objectMapper.readTree(payloads.get(0));
        JsonNode updated = objectMapper.readTree(payloads.get(1));
        JsonNode deleted = objectMapper.readTree(payloads.get(2));
        assertEquals("STUDENT_CREATED", created.path("eventType").asString());
        assertEquals("STUDENT_UPDATED", updated.path("eventType").asString());
        assertEquals("STUDENT_DELETED", deleted.path("eventType").asString());
        assertEquals("integration-admin", created.path("actor").asString());
        assertEquals("12345", updated.path("details").path("before").path("isuId").asString());
        assertEquals("54321", updated.path("details").path("after").path("isuId").asString());
        assertEquals("54321", deleted.path("details").path("before").path("isuId").asString());
        assertFalse(created.toString().contains("secret student note"));
        assertNotEquals(
                created.path("eventId").asString(),
                updated.path("eventId").asString());
        assertEquals(3, deliveryPendingCount());
    }

    @Test
    void rejectedAndRolledBackMutationsDoNotCommitOutboxEvents() {
        studentService.create(createStudent(12345, "Existing Student"));
        assertThrows(ApiException.class, () -> studentService.create(createStudent(12345, "Duplicate")));

        TransactionTemplate transaction = new TransactionTemplate(transactionManager);
        transaction.execute(status -> {
            studentService.create(createStudent(67890, "Rolled Back Student"));
            status.setRollbackOnly();
            return null;
        });

        assertEquals(1, deliveryPendingCount());
        Integer rolledBackStudents = dsl.fetchOne(
                "SELECT COUNT(*) FROM students WHERE isu_id = 67890").get(0, Integer.class);
        assertEquals(0, rolledBackStudents);
    }

    @Test
    void mutationWithoutTrustedAuthenticationDoesNotCommitStudentOrAuditEvent() {
        SecurityContextHolder.clearContext();

        assertThrows(IllegalStateException.class,
                () -> studentService.create(createStudent(13579, "Unauthenticated Mutation")));
        assertEquals(0, deliveryPendingCount());
        Integer students = dsl.fetchOne("SELECT COUNT(*) FROM students").get(0, Integer.class);
        assertEquals(0, students);
    }

    @Test
    void studentMutationSucceedsDuringNodeDowntimeAndPendingEventRetriesAfterRecovery() throws Exception {
        NODE_AVAILABLE.set(false);
        studentService.create(createStudent(24680, "Available During Outage"));
        assertEquals(1, deliveryPendingCount());

        dispatcher.dispatchPendingEvents();
        assertEquals(1, deliveryPendingCount());

        NODE_AVAILABLE.set(true);
        Thread.sleep(1_100);
        dispatcher.dispatchPendingEvents();

        assertEquals(0, deliveryPendingCount());
        assertEquals(2, RECEIVED_EVENT_IDS.size());
        assertEquals(RECEIVED_EVENT_IDS.get(0), RECEIVED_EVENT_IDS.get(1));
        assertTrue(AUTHORIZATION_HEADER_VALID.get());
    }

    private StudentCreateRequest createStudent(long isuId, String name) {
        return new StudentCreateRequest(
                name,
                "A-1",
                isuId,
                2,
                "101",
                LocalDate.of(2026, 9, 1),
                false,
                "secret student note");
    }

    private int deliveryPendingCount() {
        Integer count = dsl.fetchOne(
                "SELECT COUNT(*) FROM student_event_outbox WHERE delivered_at IS NULL").get(0, Integer.class);
        return count == null ? 0 : count;
    }

    private static HttpServer createNodeServer() {
        try {
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/internal/audit/events", exchange -> {
                String authorization = exchange.getRequestHeaders().getFirst("Authorization");
                if (!("Bearer " + SERVICE_TOKEN).equals(authorization)) {
                    AUTHORIZATION_HEADER_VALID.set(false);
                }

                String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
                Matcher matcher = EVENT_ID_PATTERN.matcher(body);
                if (!matcher.find()) {
                    exchange.sendResponseHeaders(400, -1);
                    exchange.close();
                    return;
                }
                String eventId = matcher.group(1);
                RECEIVED_EVENT_IDS.add(eventId);
                if (!NODE_AVAILABLE.get()) {
                    exchange.sendResponseHeaders(503, -1);
                    exchange.close();
                    return;
                }

                byte[] acknowledgement = ("{\"status\":\"accepted\",\"eventId\":\""
                        + eventId + "\",\"duplicate\":false}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(201, acknowledgement.length);
                exchange.getResponseBody().write(acknowledgement);
                exchange.close();
            });
            server.start();
            return server;
        } catch (IOException exception) {
            throw new ExceptionInInitializerError(exception);
        }
    }
}
