import { isPlatformBrowser } from '@angular/common';
import { Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { ModalShell } from '../../../shared/ui/modal-shell/modal-shell';
import { WebRtcService, AuditEvent } from '../../../core/webrtc/webrtc.service';
import { AlertService } from '../../../shared/ui/alert/alert.service';

export type Lab6ToolMode = 'audit' | 'import' | 'export';

@Component({
	selector: 'app-lab6-tools',
	imports: [ModalShell],
	templateUrl: './lab6-tools.html',
	styleUrl: './lab6-tools.scss',
})
export class Lab6Tools {
	private readonly platformId = inject(PLATFORM_ID);
	private readonly browser = isPlatformBrowser(this.platformId);
	private readonly realtime = inject(WebRtcService);
	private readonly alerts = inject(AlertService);

	readonly mode = signal<Lab6ToolMode | null>(null);
	readonly busy = signal(false);
	readonly events = signal<AuditEvent[]>([]);
	readonly total = signal(0);
	readonly offset = signal(0);
	readonly limit = 25;
	readonly eventType = signal<AuditEvent['eventType'] | ''>('');
	readonly studentId = signal('');
	readonly importProgress = signal('');
	readonly importResult = signal('');
	readonly importErrors = signal<string[]>([]);
	readonly exportProgress = signal('');

	open(mode: Lab6ToolMode): void {
		this.mode.set(mode);
		if (mode === 'audit') void this.loadAudit();
		if (mode === 'import') {
			this.importProgress.set('');
			this.importResult.set('');
			this.importErrors.set([]);
		}
	}

	close(): void {
		this.mode.set(null);
	}

	title(): string {
		if (this.mode() === 'import') return 'Импорт CSV';
		if (this.mode() === 'export') return 'Экспорт CSV';
		return 'Журнал действий';
	}

	async loadAudit(): Promise<void> {
		if (!this.realtime.isConnected()) {
			this.alerts.error('Нет подключения WebRTC.');
			return;
		}
		this.busy.set(true);
		try {
			const result = await this.realtime.queryAudit({
				limit: this.limit,
				offset: this.offset(),
				eventType: this.eventType() || undefined,
				studentId: this.studentId().trim() || undefined,
			});
			this.events.set(result.items);
			this.total.set(result.total);
		} catch (error) {
			this.alerts.error(error instanceof Error ? error.message : 'Не удалось загрузить журнал.');
		} finally {
			this.busy.set(false);
		}
	}

	setEventType(value: string): void {
		this.eventType.set(value as AuditEvent['eventType'] | '');
		this.offset.set(0);
	}

	setStudentId(value: string): void {
		this.studentId.set(value);
		this.offset.set(0);
	}

	async pageNext(): Promise<void> {
		if (this.offset() + this.limit >= this.total()) return;
		this.offset.update((value) => value + this.limit);
		await this.loadAudit();
	}

	async pagePrevious(): Promise<void> {
		this.offset.update((value) => Math.max(0, value - this.limit));
		await this.loadAudit();
	}

	async onImportFile(event: Event): Promise<void> {
		if (!this.browser) return;
		const input = event.target as HTMLInputElement;
		const file = input.files?.item(0);
		if (!file) return;
		input.value = '';
		if (!/\.csv$/i.test(file.name)) {
			this.alerts.error('Выберите файл с расширением .csv.');
			return;
		}
		if (file.size > 32 * 1024 * 1024) {
			this.alerts.error('Файл CSV больше 32 MiB.');
			return;
		}
		this.busy.set(true);
		this.importProgress.set('Передача...');
		this.importResult.set('');
		this.importErrors.set([]);
		try {
			const result = await this.realtime.importCsv(file, (progress) => {
				this.importProgress.set(`${progress.bytesRead} / ${progress.bytesTotal} байт`);
			});
			const conflicts = result.errors.filter((error) => error.code === 'STUDENT_CONFLICT').length;
			const summary = [
				`Создано: ${result.created}`,
				`ошибок: ${result.failed}`,
				`конфликтов в отчёте: ${conflicts}`,
			];
			if (result.cancelled) summary.push('импорт отменён');
			if (result.errorsTruncated) summary.push('список ошибок сокращён');
			if (result.fatalError) {
				summary.push(`ошибка CSV в строке ${result.fatalError.rowNumber}: ${result.fatalError.message}`);
			}
			this.importResult.set(summary.join('; '));
			this.importErrors.set(
				result.errors.map((error) =>
					`Строка ${error.rowNumber}${error.code ? ` (${error.code})` : ''}: ${error.message}`,
				),
			);
		} catch (error) {
			this.alerts.error(error instanceof Error ? error.message : 'Импорт CSV не выполнен.');
		} finally {
			this.busy.set(false);
		}
	}

	cancelImport(): void {
		this.realtime.cancelImport();
		this.importProgress.set('Отмена запрошена.');
	}

	async startExport(): Promise<void> {
		if (!this.browser) return;
		this.busy.set(true);
		this.exportProgress.set('Подготовка CSV...');
		try {
			const result = await this.realtime.exportCsv((progress) => {
				this.exportProgress.set(`Экспортировано строк: ${progress.rowsExported}`);
			});
			const copy = new Uint8Array(result.bytes.byteLength);
			copy.set(result.bytes);
			const blob = new Blob([copy.buffer], { type: 'text/csv;charset=utf-8' });
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = result.fileName;
			link.style.display = 'none';
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1_000);
			this.exportProgress.set('Загрузка завершена.');
		} catch (error) {
			this.alerts.error(error instanceof Error ? error.message : 'Экспорт CSV не выполнен.');
		} finally {
			this.busy.set(false);
		}
	}

	cancelExport(): void {
		this.realtime.cancelExport();
		this.exportProgress.set('Отмена запрошена.');
	}

	formatDetails(event: AuditEvent): string {
		return JSON.stringify(event.details ?? {}, null, 2);
	}

	formatDate(value: string): string {
		const date = new Date(value);
		return isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU');
	}
}
