import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessageKey } from '@/shared/api';
import { DataGrid, type GridAction, type GridColumn } from '@/shared/ui/data-grid';
import { maskMrn } from '@/shared/utils/mask';
import { useFormatters } from '@/tenancy';
import type { useOpdSheets } from '../hooks/use-records';
import type { OpdSheetToType } from '../types';
import { TranscribeDialog } from './TranscribeDialog';

/**
 * The paper visits waiting to be typed in (#1308), the oldest first: closed OPD visits with a
 * scanned OPD sheet and no diagnosis.
 */
export function SheetQueue({
  queue,
  onTyped,
  onClosed,
}: {
  queue: ReturnType<typeof useOpdSheets>;
  onTyped: (visit: OpdSheetToType) => void;
  /** The dialog was left without saving; its row may be gone, so the screen takes the focus. */
  onClosed: () => void;
}) {
  const { t } = useTranslation('records');
  const { t: tCommon } = useTranslation();
  const format = useFormatters();
  const rows = useMemo(() => queue.data?.pages.flatMap((page) => page.items) ?? [], [queue.data]);
  // The row as it was opened, so the dialog stays to say why when the list drops it.
  const [typing, setTyping] = useState<OpdSheetToType | null>(null);

  const columns = useMemo<GridColumn<OpdSheetToType>[]>(
    () => [
      {
        id: 'patient',
        header: t('coding.columns.patient'),
        value: (row) => row.patientName,
        hideable: false,
      },
      { id: 'mrn', header: t('coding.columns.mrn'), value: (row) => row.patientMrn, mask: maskMrn },
      {
        id: 'closed',
        header: t('sheets.columns.closed'),
        value: (row) => format.date(row.closedAt),
      },
      { id: 'doctor', header: t('coding.columns.doctor'), value: (row) => row.doctorName },
    ],
    [t, format],
  );

  const actions = useMemo<GridAction<OpdSheetToType>[]>(
    () => [
      {
        id: 'type',
        label: t('sheets.type'),
        requires: 'medicalRecord:transcribe',
        onSelect: (row) => setTyping(row),
      },
    ],
    [t],
  );

  return (
    <>
      <DataGrid
        label={t('sheets.label')}
        columns={columns}
        rows={rows}
        rowId={(row) => row.encounterId}
        rowLabel={(row) => row.patientName}
        actions={actions}
        status={queue.isPending ? 'loading' : queue.isError ? 'error' : 'ready'}
        errorMessage={queue.isError ? tCommon(errorMessageKey(queue.error)) : undefined}
        onRetry={() => void queue.refetch()}
        emptyMessage={t('sheets.empty')}
        hasNextPage={queue.hasNextPage && !queue.isPlaceholderData}
        total={queue.data?.pages[0]?.total}
        loadingMore={queue.isFetchingNextPage}
        onLoadMore={() => void queue.fetchNextPage()}
      />
      {typing && (
        <TranscribeDialog
          visit={typing}
          onClose={() => {
            setTyping(null);
            onClosed();
          }}
          onTyped={() => {
            setTyping(null);
            onTyped(typing);
          }}
        />
      )}
    </>
  );
}
