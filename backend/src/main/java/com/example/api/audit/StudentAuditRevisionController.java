package com.example.api.audit;

import com.example.api.dto.response.AuditRevisionResponse;

import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/audit")
public class StudentAuditRevisionController {
    private final StudentEventOutboxRepository repository;

    public StudentAuditRevisionController(StudentEventOutboxRepository repository) {
        this.repository = repository;
    }

    /**
     * The revision is monotonic only while outbox rows are retained; delivery status does not affect it.
     */
    @GetMapping("/revision")
    @PreAuthorize("hasAuthority('ADMIN')")
    public AuditRevisionResponse revision() {
        return new AuditRevisionResponse(repository.countEvents());
    }
}
