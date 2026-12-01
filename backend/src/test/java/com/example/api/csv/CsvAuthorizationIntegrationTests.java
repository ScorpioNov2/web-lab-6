package com.example.api.csv;

import com.example.api.audit.StudentEventOutboxRepository;
import com.example.api.dto.request.LoginRequest;
import com.example.api.dto.request.RegisterRequest;
import com.example.api.dto.request.StudentCreateRequest;
import com.example.api.dto.request.StudentPatchRequest;
import com.example.api.dto.response.AuthenticatedIdentityResponse;
import com.example.api.dto.response.AuditRevisionResponse;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.time.LocalDate;
import java.util.UUID;

import org.jooq.DSLContext;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.core.env.Environment;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
                "DB_URL=jdbc:sqlite:target/student-csv-api-integration-test.db",
                "ADMIN_USERNAME=csv-test-admin",
                "ADMIN_EMAIL=csv-test-admin@example.test",
                "ADMIN_FULL_NAME=CSV Test Administrator",
                "ADMIN_ROLE=ADMIN",
                "LAB6_AUDIT_DELIVERY_ENABLED=false",
                "LAB6_AUDIT_DELIVERY_INTERVAL_MS=3600000"
        })
class CsvAuthorizationIntegrationTests {
    private static final String ADMIN_USERNAME = "csv-test-admin";
    private static final String ADMIN_PASSWORD = randomCredential();
    private static final String TEST_JWT_SECRET = randomCredential();
    private static final String TEST_INTERNAL_TOKEN = randomCredential();
    private static final String TEST_USER_PASSWORD = randomCredential();
    private static final String ADMIN_PASSWORD_HASH =
            new BCryptPasswordEncoder().encode(ADMIN_PASSWORD);
    private static final HttpClient HTTP_CLIENT = HttpClient.newHttpClient();

    @Autowired
    private Environment environment;

    @Autowired
    private DSLContext dsl;

    @Autowired
    private StudentEventOutboxRepository outboxRepository;

    @Autowired
    private tools.jackson.databind.ObjectMapper objectMapper;

    @DynamicPropertySource
    static void testCredentials(DynamicPropertyRegistry registry) {
        registry.add("ADMIN_PASSWORD", () -> ADMIN_PASSWORD_HASH);
        registry.add("JWT_SECRET", () -> TEST_JWT_SECRET);
        registry.add("LAB6_INTERNAL_TOKEN", () -> TEST_INTERNAL_TOKEN);
    }

    @BeforeEach
    void startWithEmptyTestData() {
        int updatedAdmins = dsl.execute(
                "UPDATE users SET password = ? WHERE username = ?",
                ADMIN_PASSWORD_HASH,
                ADMIN_USERNAME);
        if (updatedAdmins != 1) {
            throw new IllegalStateException("The isolated test administrator was not initialized");
        }
        clearTestData();
    }

    @AfterEach
    void clearTestData() {
        dsl.execute("DELETE FROM student_event_outbox");
        dsl.execute("DELETE FROM students");
        dsl.execute("DELETE FROM refresh_tokens");
        dsl.execute("DELETE FROM users WHERE username <> ?", ADMIN_USERNAME);
    }

    @Test
    void identityRequiresAuthenticationAndReturnsTheTrustedRole() throws Exception {
        HttpResponse<String> anonymous = send("GET", "/api/auth/identity", null, null);
        assertEquals(401, anonymous.statusCode());

        String adminToken = login(ADMIN_USERNAME, ADMIN_PASSWORD);
        HttpResponse<String> identity = send("GET", "/api/auth/identity", null, adminToken);

        assertEquals(200, identity.statusCode());
        AuthenticatedIdentityResponse identityBody =
                objectMapper.readValue(identity.body(), AuthenticatedIdentityResponse.class);
        assertEquals(ADMIN_USERNAME, identityBody.username());
        assertEquals("ADMIN", identityBody.role());
    }

    @Test
    void auditRevisionIsAdminOnlyAndTracksCommittedMutationsNotDeliveryState() throws Exception {
        String adminToken = login(ADMIN_USERNAME, ADMIN_PASSWORD);
        assertEquals(0L, revision(adminToken).revision());

        StudentCreateRequest create = new StudentCreateRequest(
                "CSV Revision Student",
                "A-1",
                7654321,
                2,
                "101",
                LocalDate.of(2026, 9, 1),
                false,
                "");
        HttpResponse<String> created = send("POST", "/api/students", objectMapper.writeValueAsString(create), adminToken);
        assertEquals(201, created.statusCode());
        assertEquals(1L, revision(adminToken).revision());

        StudentPatchRequest update = new StudentPatchRequest(
                "CSV Revision Updated", null, 7654322L, null, null, null, null, null);
        HttpResponse<String> updated = send(
                "PATCH", "/api/students/7654321", objectMapper.writeValueAsString(update), adminToken);
        assertEquals(200, updated.statusCode());
        assertEquals(2L, revision(adminToken).revision());

        String eventId = dsl.fetchOne("SELECT event_id FROM student_event_outbox ORDER BY occurred_at LIMIT 1")
                .get(0, String.class);
        outboxRepository.markDelivered(eventId, Instant.now().toString());
        assertEquals(2L, revision(adminToken).revision());

        HttpResponse<String> deleted = send("DELETE", "/api/students/7654322", null, adminToken);
        assertEquals(204, deleted.statusCode());
        assertEquals(3L, revision(adminToken).revision());
    }

    @Test
    void userIdentityIsTrustedButCannotReadTheAuditRevision() throws Exception {
        RegisterRequest registration = new RegisterRequest(
                "CSV Test User",
                "csvtestuser",
                "csvtestuser@example.test",
                TEST_USER_PASSWORD,
                TEST_USER_PASSWORD);
        HttpResponse<String> registered = send(
                "POST", "/api/auth/register", objectMapper.writeValueAsString(registration), null);
        assertEquals(201, registered.statusCode());
        String userToken = objectMapper.readTree(registered.body()).path("accessToken").asString();

        HttpResponse<String> identity = send("GET", "/api/auth/identity", null, userToken);
        assertEquals(200, identity.statusCode());
        AuthenticatedIdentityResponse identityBody =
                objectMapper.readValue(identity.body(), AuthenticatedIdentityResponse.class);
        assertEquals("csvtestuser", identityBody.username());
        assertEquals("USER", identityBody.role());

        HttpResponse<String> forbidden = send("GET", "/api/audit/revision", null, userToken);
        assertEquals(403, forbidden.statusCode());
    }

    private String login(String username, String password) throws Exception {
        HttpResponse<String> response = send(
                "POST",
                "/api/auth/login",
                objectMapper.writeValueAsString(new LoginRequest(username, password)),
                null);
        assertEquals(200, response.statusCode());
        return objectMapper.readTree(response.body()).path("accessToken").asString();
    }

    private AuditRevisionResponse revision(String token) throws Exception {
        HttpResponse<String> response = send("GET", "/api/audit/revision", null, token);
        assertEquals(200, response.statusCode());
        return objectMapper.readValue(response.body(), AuditRevisionResponse.class);
    }

    private HttpResponse<String> send(String method, String path, String body, String token) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder()
                .uri(URI.create("http://127.0.0.1:"
                        + environment.getRequiredProperty("local.server.port")
                        + path));
        if (token != null) {
            request.header("Authorization", "Bearer " + token);
        }
        if (body != null) {
            request.header("Content-Type", "application/json");
        }
        return HTTP_CLIENT.send(
                request.method(method, body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
    }

    private static String randomCredential() {
        return UUID.randomUUID().toString().replace("-", "")
                + UUID.randomUUID().toString().replace("-", "");
    }
}
