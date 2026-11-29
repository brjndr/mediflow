import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { usePermission } from '@/access';
import { useSession } from '@/app/session';
import { errorMessageKey, isApiError } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { StatusBadge } from '@/shared/ui/status-badge';
import { DataGrid, type GridAction, type GridColumn } from '@/shared/ui/data-grid';
import { useFormatters } from '@/tenancy';
import {
  useApproveDiscount,
  useCreateDraft,
  useDiscountSettings,
  useIssueInvoice,
  usePendingCharges,
  useTaxRates,
  useUpdateDraft,
} from '../hooks/use-billing';
import { aboveLimit, previewDiscounts, taxOnNet } from '../lib/discount';
import { bpToPercent } from '../lib/tax';
import { CHARGES_MAX, MANUAL_LINES_MAX } from '../schemas';
import type { Charge, Discount, Invoice, InvoiceContent, ManualLine } from '../types';
import { AddChargePanel } from './AddChargePanel';
import { ChargeReviewDialog } from './ChargeReviewDialog';
import { ApplyPackagePanel } from './ApplyPackagePanel';
import { BILL, DiscountPanel } from './DiscountPanel';
import { ManualLineForm } from './ManualLineForm';
import { VoidChargeDialog } from './VoidChargeDialog';

/** A typed line while it is being built: the API's, with an id for the row. */
type KeyedLine = ManualLine & { key: string };

/** Refusals the desk can act on, by the server's code. Anything else is the common message. */
const REFUSED: Record<string, string> = {
  charge_unavailable: 'builder.refused.chargeUnavailable',
  charge_billed: 'builder.refused.chargeBilled',
  charge_returned: 'builder.refused.chargeReturned',
  invoice_not_draft: 'builder.refused.notDraft',
  version_conflict: 'builder.refused.conflict',
  conflict: 'builder.refused.conflict',
  empty_invoice: 'builder.refused.empty',
  discount_needs_approval: 'builder.refused.discountApproval',
  discount_exceeds: 'builder.refused.discountExceeds',
  own_discount: 'builder.refused.ownDiscount',
  discount_not_pending: 'builder.refused.discountNotPending',
  encounter_cancelled: 'builder.refused.cancelled',
};

/** A flag the desk takes off by a review (#910, #1274). */
const waitsForReview = (charge: Charge) =>
  charge.flag === 'return_review' ||
  charge.flag === 'relink_review' ||
  charge.flag === 'package_skipped';

/**
 * What a visit's bill is made of (#109): the pending charges of the visit, each put on the bill
 * or left off it, and lines the desk types in. The total is worked out on minor units, in the
 * hospital's currency. "Save draft" keeps it for later; "Issue invoice" (for `invoice:issue`)
 * saves it and gives it its number, after which it can no longer be changed. A draft already
 * saved is given as `invoice`; without one the first save makes it.
 */
export function InvoiceBuilder({
  encounterId,
  invoice,
  notice = '',
  refusal = '',
}: {
  encounterId: string;
  invoice?: Invoice;
  /** Already translated: what was done on the page this one replaced (a draft just saved). */
  notice?: string;
  /** Already translated: why that page could not issue the draft it saved (#1290). */
  refusal?: string;
}) {
  const { t } = useTranslation('billing');
  const { t: tCommon } = useTranslation();
  const format = useFormatters();
  const navigate = useNavigate();
  const canIssue = usePermission('invoice:issue');
  // Typed lines skip the price list: a permission of their own.
  const canAdjust = usePermission('invoice:adjust');
  const canVoid = usePermission('charge:void');
  // Discounts (#116): giving one, approving another person's, and the limit that decides.
  const canDiscount = usePermission('discount:apply');
  const canApprove = usePermission('discount:approve');
  const me = useSession()?.user.id;
  // The rates only estimate the tax before saving; the server works it out.
  const canSeeRates = usePermission('invoice:read');
  const rates = useTaxRates({ enabled: canSeeRates });
  const limit = useDiscountSettings({ enabled: canSeeRates });
  const approve = useApproveDiscount();
  const charges = usePendingCharges(encounterId);
  const create = useCreateDraft(encounterId);
  const update = useUpdateDraft(invoice?.id ?? '');
  const issue = useIssueInvoice();
  const status = useRef<HTMLParagraphElement>(null);
  const [said, setSaid] = useState(notice);
  // Shown until the next press, which says what happened to it.
  const [carried, setCarried] = useState(refusal);
  const [reviewing, setReviewing] = useState<Charge | null>(null);
  const [voiding, setVoiding] = useState<Charge | null>(null);
  // Set by a void: the row, and the button that had focus, leave the list.
  const voided = useRef(false);

  // The charges this bill may hold: those no other draft holds.
  const available = useMemo(
    () =>
      (charges.data?.pages.flatMap((page) => page.items) ?? []).filter(
        (charge) => !charge.invoiceId || charge.invoiceId === invoice?.id,
      ),
    [charges.data, invoice?.id],
  );
  // Another invoice still bills it (the other half of a split pair): the save would be refused,
  // so it is listed, with the reason, and not offered (#1273).
  const billedElsewhere = useCallback(
    (charge: Charge) =>
      charge.billedByInvoiceId !== undefined && charge.billedByInvoiceId !== invoice?.id,
    [invoice?.id],
  );
  // Until someone chooses, a new bill holds every pending charge it may and a draft what it held.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const held = useMemo(
    () => new Set(invoice?.lines.flatMap((line) => (line.chargeId ? [line.chargeId] : [])) ?? []),
    [invoice],
  );
  const included = useMemo(
    () =>
      picked ??
      (invoice
        ? held
        : new Set(available.filter((c) => !billedElsewhere(c)).map((charge) => charge.id))),
    [picked, invoice, held, available, billedElsewhere],
  );
  // Each typed line has an id of its own, so a row keeps its place when another is removed.
  // The discounts, by charge id or typed line key, and on the whole bill.
  const [discounts, setDiscounts] = useState<Record<string, Discount>>(() =>
    Object.fromEntries(
      (invoice?.lines ?? []).flatMap((line) =>
        line.discount ? [[line.chargeId ?? line.id, line.discount]] : [],
      ),
    ),
  );
  const [bill, setBill] = useState<Discount | undefined>(invoice?.billDiscount);
  const [manual, setManual] = useState<KeyedLine[]>(() =>
    (invoice?.lines ?? [])
      .filter((line) => !line.chargeId)
      .map(({ id, description, quantity, unitPriceMinor, taxClass }) => ({
        key: id,
        description,
        quantity,
        unitPriceMinor,
        ...(taxClass ? { taxClass } : {}),
      })),
  );
  // A bill is read whole before it is totalled: the rest of a long list is fetched at once.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = charges;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  // The draft this screen made on its first save, when issuing it then failed.
  const made = useRef<Invoice>(undefined);

  const includedCharges = available.filter((charge) => included.has(charge.id));
  // The tax and the discounts as the server will work them out, line by line, at the rates now
  // in force: tax follows what is left of a line after its discounts.
  const rateBp = (taxClass: string | undefined) =>
    rates.data?.items.find((item) => item.taxClass === taxClass)?.rateBp ?? 0;
  const priced = [
    ...includedCharges.map((charge) => ({
      key: charge.id,
      totalMinor: charge.totalMinor,
      taxClass: charge.taxClass,
    })),
    ...manual.map((line) => ({
      key: line.key,
      totalMinor: line.quantity * line.unitPriceMinor,
      taxClass: line.taxClass,
    })),
  ];
  const preview = previewDiscounts(
    priced.map((row) => ({ totalMinor: row.totalMinor, discount: discounts[row.key] })),
    bill,
  );
  const grossMinor = preview.grossMinor;
  const subtotalMinor = grossMinor - preview.discountMinor;
  const taxMinor = priced.reduce(
    (sum, row, index) =>
      sum +
      taxOnNet(
        row.totalMinor - (preview.own[index] ?? 0) - (preview.shares[index] ?? 0),
        rateBp(row.taxClass),
      ),
    0,
  );
  const totalMinor = subtotalMinor + taxMinor;
  const lineCount = includedCharges.length + manual.length;
  const needsApproval =
    limit.data !== undefined &&
    preview.discountMinor > 0 &&
    aboveLimit(preview.discountMinor, grossMinor, limit.data.limitBp);
  const content: InvoiceContent = {
    chargeIds: includedCharges.map((c) => c.id),
    manualLines: manual.map(({ key, description, quantity, unitPriceMinor, taxClass }) => ({
      description,
      quantity,
      unitPriceMinor,
      ...(taxClass ? { taxClass } : {}),
      ...(discounts[key] ? { discount: discounts[key] } : {}),
    })),
    chargeDiscounts: includedCharges.flatMap((charge) =>
      discounts[charge.id]
        ? [{ chargeId: charge.id, discount: discounts[charge.id] as Discount }]
        : [],
    ),
    ...(bill ? { billDiscount: bill } : {}),
  };

  const busy = create.isPending || update.isPending || issue.isPending || approve.isPending;
  const failed = create.error ?? update.error ?? issue.error ?? approve.error;
  // Fixed words from the error's code, never what the server wrote.
  const refusalOf = (error: unknown) => {
    const code = isApiError(error) ? error.serverCode : undefined;
    return code !== undefined && REFUSED[code] ? t(REFUSED[code]) : tCommon(errorMessageKey(error));
  };
  const failure = failed ? refusalOf(failed) : carried;

  // A line removed takes the focused button with it: focus moves to the status line.
  useLayoutEffect(() => {
    focusIfLost(status.current);
  }, [manual.length]);

  // After the dialog has closed (its own effect runs first): the voided row took focus with it.
  useEffect(() => {
    if (voided.current && !voiding) {
      voided.current = false;
      focusIfLost(status.current);
    }
  }, [voiding]);

  const toggle = useCallback(
    (charge: Charge, on: boolean) => {
      const next = new Set(included);
      if (on) next.add(charge.id);
      else next.delete(charge.id);
      setPicked(next);
      setSaid('');
    },
    [included],
  );

  const save = async (andIssue: boolean) => {
    if (busy) return;
    setCarried('');
    if (lineCount === 0) {
      setSaid(t('builder.refused.empty'));
      return;
    }
    create.reset();
    update.reset();
    issue.reset();
    approve.reset();
    setSaid('');
    // Whether this press made the draft: if issuing it then fails, the draft is not made twice.
    let created = false;
    try {
      const current = invoice ?? made.current;
      const saved = current
        ? await update.mutateAsync({ content, version: current.version })
        : await create.mutateAsync(content);
      created = current === undefined;
      if (!invoice) made.current = saved;
      if (andIssue) {
        // The invoice page says it was issued, with its number.
        await issue.mutateAsync({ invoiceId: saved.id, version: saved.version });
      } else {
        setSaid(t('builder.saved'));
      }
      // A first save is a page of its own, which says what happened (fixed words, no record).
      if (!invoice) {
        void navigate(`/billing/invoices/${saved.id}`, {
          replace: true,
          state: { saved: !andIssue },
        });
      }
    } catch (error) {
      // Said from the mutation state. A draft made by this press has a page of its own now,
      // which is told why it was not issued (#1290).
      if (created && made.current) {
        void navigate(`/billing/invoices/${made.current.id}`, {
          replace: true,
          state: { saved: true, notIssued: refusalOf(error) },
        });
      }
    }
  };

  const chargeColumns = useMemo<GridColumn<Charge>[]>(
    () => [
      {
        id: 'description',
        header: t('charges.columns.description'),
        value: (row) => row.description,
      },
      {
        id: 'source',
        header: t('charges.columns.source'),
        value: (row) => t(`charges.source.${row.source}`),
      },
      {
        id: 'quantity',
        header: t('charges.columns.quantity'),
        value: (row) => row.quantity,
        align: 'end',
      },
      {
        id: 'unitPrice',
        header: t('charges.columns.unitPrice'),
        value: (row) => format.money(row.unitPriceMinor),
        align: 'end',
      },
      {
        id: 'amount',
        header: t('charges.columns.amount'),
        value: (row) => format.money(row.totalMinor),
        align: 'end',
      },
      {
        id: 'note',
        header: t('charges.columns.note'),
        value: (row) => (row.flag ? t(`charges.flag.${row.flag}`) : t('charges.noFlag')),
        render: (row, text) =>
          row.flag ? (
            <StatusBadge tone={row.flag === 'no_price' ? 'danger' : 'warning'} label={text} />
          ) : (
            text
          ),
      },
      {
        id: 'onBill',
        header: t('charges.columns.onBill'),
        value: (row) =>
          included.has(row.id)
            ? t('charges.yes')
            : billedElsewhere(row)
              ? t('charges.billedElsewhere')
              : t('charges.no'),
      },
    ],
    [t, format, included, billedElsewhere],
  );
  const chargeActions = useMemo<GridAction<Charge>[]>(
    () => [
      {
        id: 'add',
        label: t('charges.add'),
        onSelect: (row) => toggle(row, true),
        disabled: (row) => included.has(row.id) || billedElsewhere(row),
      },
      {
        id: 'leave',
        label: t('charges.leave'),
        onSelect: (row) => toggle(row, false),
        disabled: (row) => !included.has(row.id),
      },
      {
        id: 'review',
        label: t('charges.review.action'),
        requires: 'invoice:issue',
        onSelect: (row) => setReviewing(row),
        disabled: (row) => !waitsForReview(row),
      },
      {
        id: 'void',
        label: t('charges.void.action'),
        requires: 'charge:void',
        onSelect: (row) => setVoiding(row),
        // A charge on a saved draft is taken off it and the draft saved first.
        disabled: (row) => row.invoiceId !== undefined,
      },
    ],
    [t, included, toggle, billedElsewhere],
  );

  const manualColumns = useMemo<GridColumn<KeyedLine>[]>(
    () => [
      {
        id: 'description',
        header: t('charges.columns.description'),
        value: (row) => row.description,
      },
      {
        id: 'quantity',
        header: t('charges.columns.quantity'),
        value: (row) => row.quantity,
        align: 'end',
      },
      {
        id: 'unitPrice',
        header: t('charges.columns.unitPrice'),
        value: (row) => format.money(row.unitPriceMinor),
        align: 'end',
      },
      {
        id: 'amount',
        header: t('charges.columns.amount'),
        value: (row) => format.money(row.quantity * row.unitPriceMinor),
        align: 'end',
      },
      {
        id: 'tax',
        header: t('line.taxClass'),
        value: (row) => t(`tax.class.${row.taxClass ?? 'none'}`),
      },
    ],
    [t, format],
  );
  const manualActions = useMemo<GridAction<KeyedLine>[]>(
    () => [
      {
        id: 'remove',
        label: t('line.remove'),
        onSelect: (row) => {
          setManual((lines) => lines.filter((line) => line.key !== row.key));
          setDiscounts(({ [row.key]: _gone, ...rest }) => rest);
          setSaid('');
        },
      },
    ],
    [t],
  );

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="pending-heading" className="flex flex-col gap-3">
        <h2 id="pending-heading" className="text-lg font-semibold">
          {t('charges.heading')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('charges.description')}</p>
        {canVoid && available.some((charge) => charge.invoiceId) && (
          <p className="text-sm text-muted-foreground">{t('charges.void.onDraft')}</p>
        )}
        <DataGrid
          label={t('charges.heading')}
          columns={chargeColumns}
          rows={available}
          rowId={(row) => row.id}
          rowLabel={(row) => row.description}
          actions={chargeActions}
          status={charges.isPending ? 'loading' : charges.isError ? 'error' : 'ready'}
          errorMessage={charges.isError ? tCommon(errorMessageKey(charges.error)) : undefined}
          onRetry={() => void charges.refetch()}
          emptyMessage={t('charges.empty')}
          hasNextPage={charges.hasNextPage}
          loadingMore={charges.isFetchingNextPage}
          onLoadMore={() => void charges.fetchNextPage()}
        />
        {available.length >= CHARGES_MAX && (
          <p className="text-sm text-muted-foreground">
            {t('charges.tooMany', { count: CHARGES_MAX })}
          </p>
        )}
      </section>

      <ChargeReviewDialog
        charge={reviewing}
        onClose={() => setReviewing(null)}
        onResolved={(name) => {
          // What held the bill back may be what was just reviewed.
          setCarried('');
          setSaid(t('charges.review.done', { name }));
        }}
      />

      <VoidChargeDialog
        charge={voiding}
        onClose={() => setVoiding(null)}
        onVoided={(name) => {
          voided.current = true;
          setSaid(t('charges.void.done', { name }));
        }}
      />

      <AddChargePanel
        encounterId={encounterId}
        onAdded={(chargeId) => {
          // The new charge goes on this bill; what was chosen before stays as it was.
          setPicked(new Set([...included, chargeId]));
          setSaid('');
        }}
      />

      <ApplyPackagePanel
        encounterId={encounterId}
        onAdded={(chargeId) => {
          setPicked(new Set([...included, chargeId]));
          setSaid('');
        }}
      />

      {(canAdjust || manual.length > 0) && (
        <section aria-labelledby="manual-heading" className="flex flex-col gap-3">
          <h2 id="manual-heading" className="text-lg font-semibold">
            {t('line.heading')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('line.description_hint')}</p>
          {manual.length > 0 && (
            <DataGrid
              label={t('line.heading')}
              columns={manualColumns}
              rows={manual}
              rowId={(row) => row.key}
              rowLabel={(row) => row.description}
              actions={manualActions}
              status="ready"
              emptyMessage={t('line.none')}
            />
          )}
          {!canAdjust ? null : manual.length < MANUAL_LINES_MAX ? (
            <ManualLineForm
              onAdd={(line) => {
                setManual((lines) => [...lines, { ...line, key: crypto.randomUUID() }]);
                setSaid('');
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {t('line.tooMany', { count: MANUAL_LINES_MAX })}
            </p>
          )}
        </section>
      )}

      {(canDiscount || preview.discountMinor > 0) && lineCount > 0 && (
        <DiscountPanel
          targets={priced.map((row) => ({
            key: row.key,
            label:
              includedCharges.find((charge) => charge.id === row.key)?.description ??
              manual.find((line) => line.key === row.key)?.description ??
              '',
          }))}
          discounts={discounts}
          bill={bill}
          canApply={canDiscount}
          onApply={(target, discount) => {
            if (target === BILL) setBill(discount);
            else setDiscounts((current) => ({ ...current, [target]: discount }));
            setSaid('');
          }}
          onRemove={(target) => {
            if (target === BILL) setBill(undefined);
            else setDiscounts(({ [target]: _gone, ...rest }) => rest);
            setSaid('');
          }}
        />
      )}

      <section aria-labelledby="total-heading" className="flex flex-col gap-3 border-t pt-4">
        <h2 id="total-heading" className="text-lg font-semibold">
          {t('builder.totalHeading')}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t('builder.lineCount', { count: lineCount })}
        </p>
        {(taxMinor > 0 || preview.discountMinor > 0) && (
          <dl className="grid max-w-xs grid-cols-2 gap-x-4 text-sm">
            {preview.discountMinor > 0 && (
              <>
                <dt className="text-muted-foreground">{t('discount.beforeDiscount')}</dt>
                <dd className="text-right" data-testid="invoice-gross">
                  {format.money(grossMinor)}
                </dd>
                <dt className="text-muted-foreground">{t('discount.discount')}</dt>
                <dd className="text-right" data-testid="invoice-discount">
                  {format.money(preview.discountMinor)}
                </dd>
              </>
            )}
            <dt className="text-muted-foreground">{t('tax.beforeTax')}</dt>
            <dd className="text-right" data-testid="invoice-subtotal">
              {format.money(subtotalMinor)}
            </dd>
            {taxMinor > 0 && (
              <>
                <dt className="text-muted-foreground">{t('tax.tax')}</dt>
                <dd className="text-right" data-testid="invoice-tax">
                  {format.money(taxMinor)}
                </dd>
              </>
            )}
          </dl>
        )}
        {preview.exceeds && (
          <p role="alert" className="text-sm text-destructive">
            {t('discount.exceeds')}
          </p>
        )}
        {needsApproval && limit.data && (
          <p className="text-sm" data-testid="discount-needs-approval">
            {t('discount.needsApproval', { limit: bpToPercent(limit.data.limitBp) })}
          </p>
        )}
        {invoice?.discountStatus === 'pending' && (
          <div className="flex flex-col items-start gap-2" data-testid="discount-pending">
            <p className="text-sm font-medium">{t('discount.pending')}</p>
            {canApprove && invoice.discountAppliedBy !== me ? (
              <Button
                type="button"
                variant="outline"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busy) return;
                  setSaid('');
                  approve.mutate(
                    { invoiceId: invoice.id, version: invoice.version },
                    { onSuccess: () => setSaid(t('discount.approved')) },
                  );
                }}
              >
                {approve.isPending ? t('discount.approving') : t('discount.approve')}
              </Button>
            ) : (
              <p className="text-sm text-muted-foreground">
                {invoice.discountAppliedBy === me && canApprove
                  ? t('discount.someoneElse')
                  : t('discount.waiting')}
              </p>
            )}
          </div>
        )}
        {invoice?.discountStatus === 'approved' && (
          <p className="text-sm text-muted-foreground">{t('discount.approvedNote')}</p>
        )}
        <p className="text-2xl font-semibold" data-testid="invoice-total">
          <span className="sr-only">{t('builder.total')}: </span>
          {format.money(totalMinor)}
        </p>
        <p
          ref={status}
          tabIndex={-1}
          role="status"
          className="text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 empty:hidden"
        >
          {said}
        </p>
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            aria-disabled={busy || undefined}
            onClick={() => void save(false)}
          >
            {create.isPending || update.isPending ? t('builder.saving') : t('builder.saveDraft')}
          </Button>
          {canIssue && (
            <Button type="button" aria-disabled={busy || undefined} onClick={() => void save(true)}>
              {issue.isPending ? t('builder.issuing') : t('builder.issue')}
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}
