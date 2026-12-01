const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_OFFSET = 10_000;

function includesStudentId(event, studentId) {
	return event.studentId === studentId
		|| event.details.before?.isuId === studentId
		|| event.details.after?.isuId === studentId;
}

export function queryAuditEvents(events, {
	limit = DEFAULT_LIMIT,
	offset = 0,
	eventType,
	studentId,
} = {}) {
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		throw new RangeError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
	}
	if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
		throw new RangeError(`offset must be an integer between 0 and ${MAX_OFFSET}`);
	}
	if (eventType !== undefined && !['STUDENT_CREATED', 'STUDENT_UPDATED', 'STUDENT_DELETED'].includes(eventType)) {
		throw new TypeError('eventType is unsupported');
	}
	if (studentId !== undefined && (typeof studentId !== 'string' || !/^[1-9]\d{0,18}$/.test(studentId)
		|| BigInt(studentId) > 9_223_372_036_854_775_807n)) {
		throw new TypeError('studentId is invalid');
	}

	const filtered = [...events]
		.reverse()
		.filter((event) => eventType === undefined || event.eventType === eventType)
		.filter((event) => studentId === undefined || includesStudentId(event, studentId));

	return {
		items: filtered.slice(offset, offset + limit),
		total: filtered.length,
		limit,
		offset,
	};
}
