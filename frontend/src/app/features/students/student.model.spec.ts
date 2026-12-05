import { parseStudentJson } from './student.model';

describe('parseStudentJson', () => {
	it('preserves int64 ISU identifiers without changing other JSON values', () => {
		const result = parseStudentJson<{
			content: { isuId: string; dormitoryNumber: number; notes: string }[];
		}>(
			'{"content":[{"isuId":9007199254740993,"dormitoryNumber":2,"notes":"\\"isuId\\":9007199254740995"}]}',
		);

		expect(result.content[0].isuId).toBe('9007199254740993');
		expect(result.content[0].dormitoryNumber).toBe(2);
		expect(result.content[0].notes).toBe('"isuId":9007199254740995');
	});

	it('leaves string ISU identifiers unchanged', () => {
		const result = parseStudentJson<{ isuId: string }>('{"isuId":"9007199254740993"}');

		expect(result.isuId).toBe('9007199254740993');
	});
});
