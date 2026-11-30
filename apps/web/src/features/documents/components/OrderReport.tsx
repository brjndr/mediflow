import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Clock, FileCheck, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermission } from '@/access';
import type { SlotProps } from '@/registry';
import { errorMessageKey } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { Dialog } from '@/shared/ui/dialog';
import { useDocumentLink, usePatientDocuments } from '../hooks/use-documents';
import type { DocumentStatus, PatientDocument } from '../types';
import { ReportPicker } from './ReportPicker';
import { UploadForm } from './UploadForm';

/** The words and the icon of a linked report, by where its file stands. */
const STATES: Record<DocumentStatus, { key: string; icon: typeof Clock }> = {
  pending: { key: 'report.pending', icon: Clock },
  scanning: { key: 'report.scanning', icon: Clock },
  clean: { key: 'report.received', icon: FileCheck },
  infected: { key: 'report.blocked', icon: TriangleAlert },
  failed: { key: 'report.blocked', icon: TriangleAlert },
  purged: { key: 'report.purged', icon: TriangleAlert },
};

/**
 * The outside report of an order got outside the hospital (`order.row.outside`, #1251), beside
 * the order for `document:read`: "Report received" once a linked file has passed the scan, with
 * "Open report", and for `document:upload` "Add outside report", which attaches a file to this
 * order, and "Link uploaded report" (#1309), which picks one already on the record (both only with
 * `order:read`, which the API wants too). Shown on the consultation and, on the "Obtained outside"
 * stage, the laboratory and radiology worklists (#1311). Given ids, the order's name, whether it was cancelled, and `onStale` to read the orders again.
 */
export default function OrderReport({ context }: SlotProps) {
  const canRead = usePermission('document:read');
  const { orderId, patientId, encounterId, orderName, cancelled, onStale } = context ?? {};
  if (
    !canRead ||
    typeof orderId !== 'string' ||
    typeof patientId !== 'string' ||
    typeof encounterId !== 'string' ||
    typeof orderName !== 'string'
  ) {
    return null;
  }
  return (
    <Reports
      // Keyed by the order: another order's reports and form are never carried over.
      key={orderId}
      orderId={orderId}
      patientId={patientId}
      encounterId={encounterId}
      orderName={orderName}
      cancelled={cancelled === true}
      onStale={typeof onStale === 'function' ? (onStale as () => void) : undefined}
    />
  );
}

function Reports({
  orderId,
  patientId,
  encounterId,
  orderName,
  cancelled,
  onStale,
}: {
  orderId: string;
  patientId: string;
  encounterId: string;
  orderName: string;
  cancelled: boolean;
  onStale: (() => void) | undefined;
}) {
  const { t } = useTranslation('documents');
  const { t: tCommon } = useTranslation();
  // The API also wants order:read to link a file: a worklist is seen without it.
  const mayRead = usePermission('order:read');
  const canUpload = usePermission('document:upload') && mayRead;
  const documents = usePatientDocuments(patientId, {
    category: '',
    includeRetired: false,
    orderId,
  });
  const link = useDocumentLink();
  const rows = useMemo(
    () => documents.data?.pages.flatMap((page) => page.items) ?? [],
    [documents.data],
  );
  const [adding, setAdding] = useState(false);
  const [linking, setLinking] = useState(false);
  const [message, setMessage] = useState({ text: '', count: 0 });
  const say = (text: string) => setMessage((now) => ({ text, count: now.count + 1 }));
  const status = useRef<HTMLParagraphElement>(null);
  // A button that goes away ("Try again", "More reports") leaves focus on the status line.
  useLayoutEffect(() => {
    if (message.count > 0) focusIfLost(status.current);
  }, [message]);
  // The server refused the upload because the order changed: read the orders again on closing.
  const stale = useRef(false);
  const close = (open: boolean) => {
    if (!open) setLinking(false);
    setAdding(open);
    if (!open && stale.current) {
      stale.current = false;
      onStale?.();
    }
  };
  // A scan that ends while the row is on screen is announced: the list as it was is kept, and
  // compared when it changes.
  const [before, setBefore] = useState(rows);
  if (before !== rows) {
    setBefore(rows);
    const scanned = rows.find((now) => {
      const was = before.find((one) => one.id === now.id)?.status;
      return (
        (was === 'pending' || was === 'scanning') &&
        (now.status === 'clean' || now.status === 'infected')
      );
    });
    if (scanned) say(t(STATES[scanned.status].key, { title: scanned.title }));
  }

  const open = (document: PatientDocument) => {
    if (link.isPending) return;
    link.mutate(document.id, {
      onSuccess: (url) => {
        window.open(url, '_blank', 'noopener,noreferrer');
        say(t('open.done', { title: document.title }));
      },
      onError: (error) => say(tCommon(errorMessageKey(error))),
    });
  };

  return (
    <div className="flex flex-col items-start gap-1.5">
      {documents.isError && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {t('report.error')}
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={t('report.retryNamed', { order: orderName })}
            aria-disabled={documents.isFetching || undefined}
            onClick={() => {
              if (documents.isFetching) return;
              void documents.refetch().then((result) => {
                if (!result.isError) say(t('report.read'));
              });
            }}
          >
            {tCommon('grid.retry')}
          </Button>
        </p>
      )}
      {rows.map((document) => {
        const { key, icon: Icon } = STATES[document.status];
        return (
          <div key={document.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="inline-flex items-start gap-1.5">
              <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="break-words">{t(key, { title: document.title })}</span>
            </span>
            {document.status === 'clean' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={t('report.openNamed', { title: document.title, order: orderName })}
                aria-disabled={link.isPending || undefined}
                onClick={() => open(document)}
              >
                {t('report.open')}
              </Button>
            )}
          </div>
        );
      })}
      {documents.hasNextPage && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-disabled={documents.isFetchingNextPage || undefined}
          onClick={() => {
            if (documents.isFetchingNextPage) return;
            void documents.fetchNextPage().then((result) => {
              if (!result.isError) say(t('report.moreShown'));
            });
          }}
        >
          {t('report.more')}
        </Button>
      )}
      <p
        ref={status}
        tabIndex={-1}
        role="status"
        className="text-sm outline-none empty:hidden focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        {message.text && <span key={message.count}>{message.text}</span>}
      </p>
      {canUpload && !cancelled && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={t('report.addNamed', { order: orderName })}
          onClick={() => setAdding(true)}
        >
          {t('report.add')}
        </Button>
      )}
      {canUpload && !cancelled && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={t('link.actionNamed', { order: orderName })}
          onClick={() => setLinking(true)}
        >
          {t('link.action')}
        </Button>
      )}
      <Dialog
        open={linking}
        onOpenChange={(open) => (open ? setLinking(true) : close(false))}
        title={t('link.actionNamed', { order: orderName })}
        closeLabel={t('close')}
      >
        <ReportPicker
          patientId={patientId}
          encounterId={encounterId}
          orderId={orderId}
          onOrderChanged={() => {
            stale.current = true;
          }}
          onLinked={(document) => {
            setLinking(false);
            say(t('link.done', { title: document.title }));
          }}
        />
      </Dialog>
      <Dialog
        open={adding}
        onOpenChange={close}
        title={t('report.addNamed', { order: orderName })}
        closeLabel={t('close')}
      >
        <UploadForm
          patientId={patientId}
          orderId={orderId}
          onClose={() => close(false)}
          onOrderChanged={() => {
            stale.current = true;
          }}
          onUploaded={(document) => {
            setAdding(false);
            say(t('upload.done', { title: document.title }));
          }}
        />
      </Dialog>
    </div>
  );
}
