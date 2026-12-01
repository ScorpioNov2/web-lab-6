import { CsvFormatError, parseCsvRows, STUDENT_CSV_COLUMNS } from './csv-format.js';
import { JavaApiError } from './java-api-client.js';

const MAX_IMPORT_ROWS = 10_000;
const MAX_REPORTED_ERRORS = 100;
const MAX_FILE_BYTES = 32 * 1_024 * 1_024;
const MAX_RECORD_BYTES = 64 * 1_024;
const MAX_ISU_ID = 9_223_372_036_854_775_807n;

export async function importStudents({
	input,
	apiClient,
	signal,
	onProgress,
	maxRows = MAX_IMPORT_ROWS,
	maxReportedErrors = MAX_REPORTED_ERRORS,
	maxFileBytes = MAX_FILE_BYTES,
	maxRecordBytes = MAX_RECORD_BYTES,
}) {
	validateLimit('maxRows', maxRows, 1, MAX_IMPORT_ROWS);
	validateLimit('maxReportedErrors', maxReportedErrors, 0, MAX_REPORTED_ERRORS);
	validateLimit('maxFileBytes', maxFileBytes, 1, MAX_FILE_BYTES);
	validateLimit('maxRecordBytes', maxRecordBytes, 1, MAX_RECORD_BYTES);

	const result = {
		rowsSeen: 0,
		created: 0,
		failed: 0,
		errors: [],
		errorsTruncated: false,
		cancelled: false,
		fatalError: null,
	};

	const addError = (error) => {
		result.failed += 1;
		if (result.errors.length < maxReportedErrors) {
			result.errors.push(error);
		} else {
			result.errorsTruncated = true;
		}
	};

	try {
		await apiClient.requireAdmin({ signal });
		let columns;
		for await (const row of parseCsvRows(input, {
			maxBytes: maxFileBytes,
			maxRecordBytes,
			maxColumns: STUDENT_CSV_COLUMNS.length,
			signal,
		})) {
			signal?.throwIfAborted();
			if (!columns) {
				columns = validateHeader(row);
				continue;
			}

			result.rowsSeen += 1;
			if (result.rowsSeen > maxRows) {
				throw new CsvFormatError(`CSV input contains more than ${maxRows} data rows`, result.rowsSeen + 1);
			}

			const rowNumber = result.rowsSeen + 1;
			if (row.length !== columns.length) {
				addError({ rowNumber, message: `Expected ${columns.length} columns but found ${row.length}` });
			} else {
				try {
					const student = convertRow(row, columns);
					await apiClient.createStudent(student, { signal });
					result.created += 1;
				} catch (error) {
					if (signal?.aborted) throw error;
					addError({
						rowNumber,
						code: error instanceof JavaApiError && error.statusCode === 409
							? 'STUDENT_CONFLICT'
							: error instanceof JavaApiError
								? 'JAVA_API_REJECTED'
								: 'INVALID_ROW',
						message: (error instanceof Error ? error.message : 'Row could not be imported')
							.slice(0, 500),
						...(error instanceof JavaApiError ? { statusCode: error.statusCode } : {}),
					});
				}
			}

			if (onProgress) {
				await onProgress({
					rowsSeen: result.rowsSeen,
					created: result.created,
					failed: result.failed,
				});
			}
		}

		if (!columns) {
			throw new CsvFormatError('CSV input is empty or missing a header row', 1);
		}
	} catch (error) {
		if (signal?.aborted) {
			result.cancelled = true;
		} else if (error instanceof CsvFormatError) {
			result.fatalError = {
				rowNumber: error.rowNumber,
				message: error.message,
			};
		} else {
			throw error;
		}
	}

	return result;
}

function validateLimit(name, value, minimum, maximum) {
	if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new TypeError(`${name} must be an integer between ${minimum} and ${maximum}`);
	}
}

function validateHeader(row) {
	const header = row.map((column) => column.trim());
	const duplicate = header.find((column, index) => header.indexOf(column) !== index);
	if (duplicate) {
		throw new CsvFormatError(`CSV header contains duplicate column "${duplicate}"`, 1);
	}
	if (header.length !== STUDENT_CSV_COLUMNS.length
		|| STUDENT_CSV_COLUMNS.some((column) => !header.includes(column))) {
		throw new CsvFormatError(`CSV header must contain exactly: ${STUDENT_CSV_COLUMNS.join(', ')}`, 1);
	}
	return header;
}

function convertRow(row, columns) {
	const values = Object.fromEntries(columns.map((column, index) => [column, row[index]]));
	const isuId = values.isuId.trim();
	if (!/^\d{1,19}$/.test(isuId) || BigInt(isuId) > MAX_ISU_ID || BigInt(isuId) < 1n) {
		throw new TypeError('isuId must be a positive 64-bit integer');
	}
	const dormitoryNumber = values.dormitoryNumber.trim();
	if (!/^\d+$/.test(dormitoryNumber)
		|| !Number.isSafeInteger(Number(dormitoryNumber))
		|| Number(dormitoryNumber) < 1
		|| Number(dormitoryNumber) > 2_147_483_647) {
		throw new TypeError('dormitoryNumber must be a positive integer');
	}
	const foreigner = values.foreigner.trim().toLowerCase();
	if (foreigner !== 'true' && foreigner !== 'false') {
		throw new TypeError('foreigner must be true or false');
	}

	return {
		fullName: values.fullName.trim(),
		groupName: values.groupName.trim(),
		isuId,
		dormitoryNumber: Number(dormitoryNumber),
		roomNumber: values.roomNumber.trim(),
		settlementTerm: values.settlementTerm.trim(),
		foreigner: foreigner === 'true',
		notes: values.notes === '' ? null : values.notes,
	};
}
