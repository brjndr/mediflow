import { useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessageKey, isApiError } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { useFormatters } from '@/tenancy';
import { useLinkDocumentOrder, usePatientDocuments } from '../hooks/use-documents';
import type { PatientDocument } from '../types';

/** What the order itself no longer allows: the orders are read again. */
const ORDER_REFUSED: Record<string, string> = {
  order_not_outside: 'upload.errors.notOutside',
  order_cancelled: 'upload.errors.orderCancelled',
};
/** The report is no longer as it was listed. */
const REPORT_CHANGED = ['conflict', 'already_linked', 'already_retired', 'document_blocked'];

/**
 * The outside reports already on the record that can answer an order (#1309): those naming no
 * order, filed under the order's visit or under none. Choosing one links it. In a titled dialog.
 */
export function ReportPicker({
  patientId,
  encounterId,
  orderId,
  onLinked,
  onOrderChanged,
}: {
  patientId: string;
  /** The order's visit. */
  encounterId: string;
  orderId: string;
  onLinked: (document: PatientDocument) => void;
  onOrderChanged: () => void;
}) {
  const { t } = useTranslation('documents');
  const { t: tCommon } = useTranslation();
  const format = useFormatters();
  const documents = usePatientDocuments(patientId, {
    category: '',
    includeRetired: false,
    linkableVisitId: encounterId,
  });
  const link = useLinkDocumentOrder(orderId);
  const rows = useMemo(
    () => documents.data?.pages.flatMap((page) => page.items) ?? [],
    [documents.data],
  );
  const status = useRef<HTMLParagraphElement>(null);
  // A row or a button that goes away leaves focus on the line above the list.
  useLayoutEffect(() => {
    if (link.isError || documents.data) focusIfLost(status.current);
  }, [link.isError, documents.data]);

  const choose = (document: PatientDocument) => {
    if (link.isPending) return;
    link.mutate(document, {
      onSuccess: onLinked,
      onError: (error) => {
        const code = isApiError(error) ? error.serverCode : undefined;
        if (code !== undefined && code in ORDER_REFUSED) onOrderChanged();
      },
    });
  };

  const code = isApiError(link.error) ? link.error.serverCode : undefined;
  const failure = link.error
    ? code !== undefined && code in ORDER_REFUSED
      ? t(ORDER_REFUSED[code]!)
      : code !== undefined && REPORT_CHANGED.includes(code)
        ? t('link.errors.changed')
        : tCommon(errorMessageKey(link.error))
    : undefined;

  return (
    <div className="flex flex-col gap-3">
      <p
        ref={status}
        tabIndex={-1}
        className="text-sm text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {t('link.note')}
      </p>
      <p role="status" className="text-sm empty:hidden">
        {documents.isPending
          ? t('link.loading')
          : documents.data && rows.length === 0
            ? t('link.empty')
            : ''}
      </p>
      {failure && (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {documents.isError && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {t('report.error')}
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-disabled={documents.isFetching || undefined}
            onClick={() => {
              if (!documents.isFetching) void documents.refetch();
            }}
          >
            {tCommon('grid.retry')}
          </Button>
        </p>
      )}
      {rows.length > 0 && (
        <ul className="flex flex-col divide-y rounded-md border">
          {rows.map((document) => (
            <li key={document.id} className="flex flex-wrap items-center gap-2 p-3 text-sm">
              <div className="min-w-0 flex-1">
                <p className="break-words font-medium">{document.title}</p>
                <p className="break-words text-muted-foreground">
                  {t('link.added', {
                    file: document.fileName,
                    time: format.dateTime(document.createdAt),
                    status: t(`status.${document.status}`),
                  })}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={t('link.chooseNamed', { title: document.title })}
                aria-disabled={link.isPending || undefined}
                onClick={() => choose(document)}
              >
                {t('link.choose')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {documents.hasNextPage && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          aria-disabled={documents.isFetchingNextPage || undefined}
          onClick={() => {
            if (!documents.isFetchingNextPage) void documents.fetchNextPage();
          }}
        >
          {t('report.more')}
        </Button>
      )}
    </div>
  );
}
