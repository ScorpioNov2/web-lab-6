package com.example.api.audit;

import com.example.api.service.domain.student.StudentRecord;

public record StudentAuditSnapshot(
        String isuId,
        String fullName,
        String groupName,
        int dormitoryNumber,
        String roomNumber,
        String settlementTerm,
        boolean foreigner) {
    public static StudentAuditSnapshot from(StudentRecord student) {
        return new StudentAuditSnapshot(
                Long.toString(student.isuId()),
                student.fullName(),
                student.groupName(),
                student.dormitoryNumber(),
                student.roomNumber(),
                student.settlementTerm().toString(),
                student.foreigner());
    }
}
