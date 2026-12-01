export const STUDENT_CSV_COLUMNS = Object.freeze([
	'fullName',
	'groupName',
	'isuId',
	'dormitoryNumber',
	'roomNumber',
	'settlementTerm',
	'foreigner',
	'notes',
]);

export class CsvFormatError extends Error {
	constructor(message, rowNumber) {
		super(message);
		this.name = 'CsvFormatError';
		this.rowNumber = rowNumber;
	}
}

export async function* parseCsvRows(source, {
	maxBytes = 32 * 1_024 * 1_024,
	maxRecordBytes = 64 * 1_024,
	maxColumns = STUDENT_CSV_COLUMNS.length,
	signal,
} = {}) {
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let bytesRead = 0;
	let field = '';
	let recordBytes = 0;
	let row = [];
	let state = 'field-start';
	let rowNumber = 1;
	let skipLineFeed = false;
	let hasInput = false;

	function append(character) {
		const size = Buffer.byteLength(character, 'utf8');
		addRecordBytes(size);
		field += character;
	}

	function addRecordBytes(size) {
		recordBytes += size;
		if (recordBytes > maxRecordBytes) {
			throw new CsvFormatError(`CSV record exceeds ${maxRecordBytes} bytes`, rowNumber);
		}
	}

	function finishField() {
		row.push(field);
		if (row.length > maxColumns) {
			throw new CsvFormatError(`CSV record contains more than ${maxColumns} columns`, rowNumber);
		}
		field = '';
	}

	function finishRecord() {
		finishField();
		const completed = row;
		row = [];
		recordBytes = 0;
		state = 'field-start';
		rowNumber += 1;
		return completed;
	}

	function* processText(text) {
		for (let index = 0; index < text.length; index += 1) {
			let character = text[index];
			if (!hasInput) {
				hasInput = true;
				if (character === '\uFEFF') continue;
			}
			if (skipLineFeed) {
				skipLineFeed = false;
				if (character === '\n') continue;
			}

			if (state === 'quoted') {
				if (character === '"') {
					state = 'after-quote';
				} else {
					append(character);
				}
				continue;
			}

			if (state === 'after-quote') {
				if (character === '"') {
					append('"');
					state = 'quoted';
				} else if (character === ',') {
					finishField();
					addRecordBytes(1);
					state = 'field-start';
				} else if (character === '\r' || character === '\n') {
					yield finishRecord();
					if (character === '\r') skipLineFeed = true;
				} else {
					throw new CsvFormatError('Unexpected character after a quoted CSV field', rowNumber);
				}
				continue;
			}

			if (character === ',') {
				finishField();
				addRecordBytes(1);
				state = 'field-start';
				continue;
			}
			if (character === '\r' || character === '\n') {
				yield finishRecord();
				if (character === '\r') skipLineFeed = true;
				continue;
			}
			if (character === '"') {
				if (state !== 'field-start') {
					throw new CsvFormatError('A quoted CSV field must begin with a quote', rowNumber);
				}
				state = 'quoted';
				continue;
			}

			state = 'unquoted';
			append(character);
		}
	}

	const iterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]?.();
	if (!iterator) throw new TypeError('CSV input must be an iterable byte stream');
	let reachedEnd = false;
	try {
		while (true) {
			const { value: chunk, done } = await readNext(iterator, source, signal);
			if (done) {
				reachedEnd = true;
				break;
			}
			const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
			bytesRead += buffer.byteLength;
			if (bytesRead > maxBytes) {
				throw new CsvFormatError(`CSV input exceeds ${maxBytes} bytes`, rowNumber);
			}
			for (const completedRow of processText(decoder.decode(buffer, { stream: true }))) {
				yield completedRow;
			}
		}
		for (const completedRow of processText(decoder.decode())) {
			yield completedRow;
		}
	} catch (error) {
		if (error instanceof TypeError && error.message.includes('encoded data')) {
			throw new CsvFormatError('CSV input must contain valid UTF-8', rowNumber);
		}
		throw error;
	} finally {
		if (!reachedEnd) await iterator.return?.();
	}

	if (state === 'quoted') {
		throw new CsvFormatError('CSV input ends inside a quoted field', rowNumber);
	}
	if (field.length > 0 || row.length > 0 || state !== 'field-start') {
		yield finishRecord();
	}
}

function readNext(iterator, source, signal) {
	if (!signal) return iterator.next();
	signal.throwIfAborted();
	let onAbort;
	const aborted = new Promise((_, reject) => {
		onAbort = () => {
			source.destroy?.(signal.reason);
			reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
		};
		signal.addEventListener('abort', onAbort, { once: true });
	});
	return Promise.race([iterator.next(), aborted]).finally(() => {
		signal.removeEventListener('abort', onAbort);
	});
}

export function encodeCsvRow(values) {
	return `${values.map((value) => {
		const text = value === null || value === undefined ? '' : String(value);
		return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	}).join(',')}\r\n`;
}
