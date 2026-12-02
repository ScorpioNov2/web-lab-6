import { toValidationResult, ValidationResult } from '../../shared/validation/validation-result';
import { StudentPayload } from './student.model';

export function validateStudentForm(form: StudentPayload): ValidationResult {
	const errors: string[] = [];

	if (!form.fullName || form.fullName.trim() === '' || /\d/.test(form.fullName)) {
		errors.push('ФИО студента не должно быть пустым или содержать число!');
	}

	if (!form.groupName || form.groupName.trim() === '') {
		errors.push('Название группы/класса не должно быть пустым!');
	}

	if (!/^[1-9]\d*$/.test(form.isuId)
		|| (() => { try { return BigInt(form.isuId) > 9_223_372_036_854_775_807n; } catch { return true; } })()) {
		errors.push('Номер ISU ID должен быть корректным числом!');
	}

	if (!form.dormitoryNumber || isNaN(form.dormitoryNumber) || form.dormitoryNumber <= 0) {
		errors.push('Номер корпуса общежития должен быть числом!');
	}

	if (!form.roomNumber || form.roomNumber.trim() === '') {
		errors.push('Номер комнаты не должен быть пустым!');
	}

	if (!form.settlementTerm) {
		errors.push('Пожалуйста, выберите срок проживания!');
	}

	return toValidationResult(errors);
}
