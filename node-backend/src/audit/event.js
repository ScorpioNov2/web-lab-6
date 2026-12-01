const EVENT_TYPES = new Set(['STUDENT_CREATED', 'STUDENT_UPDATED', 'STUDENT_DELETED']);
const EVENT_KEYS = ['eventId', 'occurredAt', 'actor', 'eventType', 'studentId', 'details'];
const SNAPSHOT_KEYS = [
	'isuId',
	'fullName',
	'groupName',
	'dormitoryNumber',
	'roomNumber',
	'settlementTerm',
	'foreigner',
];
const MAX_STUDENT_ID = 9_223_372_036_854_775_807n;

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveStudentId(value) {
	if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return false;
	return BigInt(value) <= MAX_STUDENT_ID;
}

function hasExactKeys(value, expectedKeys) {
	const keys = Object.keys(value).sort();
	const sortedExpectedKeys = [...expectedKeys].sort();
	return keys.length === sortedExpectedKeys.length
		&& keys.every((key, index) => key === sortedExpectedKeys[index]);
}

function isValidDate(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00.000Z`);
	return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function validateSnapshot(snapshot) {
	if (!isObject(snapshot) || !hasExactKeys(snapshot, SNAPSHOT_KEYS)) return false;
	return isPositiveStudentId(snapshot.isuId)
		&& typeof snapshot.fullName === 'string'
		&& snapshot.fullName.length > 0
		&& snapshot.fullName.length <= 255
		&& typeof snapshot.groupName === 'string'
		&& snapshot.groupName.length > 0
		&& snapshot.groupName.length <= 100
		&& Number.isSafeInteger(snapshot.dormitoryNumber)
		&& snapshot.dormitoryNumber > 0
		&& typeof snapshot.roomNumber === 'string'
		&& snapshot.roomNumber.length > 0
		&& snapshot.roomNumber.length <= 50
		&& isValidDate(snapshot.settlementTerm)
		&& typeof snapshot.foreigner === 'boolean';
}

export function validateAuditEvent(value) {
	if (!isObject(value) || !hasExactKeys(value, EVENT_KEYS)) {
		throw new TypeError('Audit event has an invalid shape');
	}

	if (typeof value.eventId !== 'string'
		|| !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.eventId)) {
		throw new TypeError('Audit event ID must be a UUID');
	}
	if (typeof value.occurredAt !== 'string'
		|| !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value.occurredAt)) {
		throw new TypeError('Audit event timestamp must be a UTC ISO-8601 value');
	}
	const [date, time] = value.occurredAt.split('T');
	const [hour, minute, second] = time.slice(0, -1).split(':').map(Number);
	if (!isValidDate(date) || hour > 23 || minute > 59 || second > 59) {
		throw new TypeError('Audit event timestamp must be a valid UTC ISO-8601 value');
	}
	if (typeof value.actor !== 'string' || value.actor.trim().length === 0 || value.actor.length > 128) {
		throw new TypeError('Audit event actor is invalid');
	}
	if (!EVENT_TYPES.has(value.eventType)) {
		throw new TypeError('Audit event type is unsupported');
	}
	if (!isPositiveStudentId(value.studentId)) {
		throw new TypeError('Audit event student ID is invalid');
	}
	if (!isObject(value.details)) {
		throw new TypeError('Audit event details must be an object');
	}

	const expectedDetailKeys = value.eventType === 'STUDENT_CREATED'
		? ['after']
		: value.eventType === 'STUDENT_UPDATED'
			? ['before', 'after']
			: ['before'];
	if (!hasExactKeys(value.details, expectedDetailKeys)) {
		throw new TypeError('Audit event details do not match its event type');
	}
	for (const snapshot of Object.values(value.details)) {
		if (!validateSnapshot(snapshot)) {
			throw new TypeError('Audit event contains an invalid student snapshot');
		}
	}
	if (value.eventType !== 'STUDENT_DELETED' && value.details.after.isuId !== value.studentId) {
		throw new TypeError('Audit event student ID must match the after snapshot');
	}
	if (value.eventType === 'STUDENT_DELETED' && value.details.before.isuId !== value.studentId) {
		throw new TypeError('Audit event student ID must match the before snapshot');
	}

	return value;
}

export const SUPPORTED_AUDIT_EVENT_TYPES = Object.freeze([...EVENT_TYPES]);
