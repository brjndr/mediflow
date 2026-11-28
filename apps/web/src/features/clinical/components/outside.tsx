import { useLayoutEffect, useRef } from 'react';
import { PackageCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isApiError } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { Form, SelectField, SubmitButton, useZodForm } from '@/shared/ui/form';
import { useMarkOutside } from '../hooks/use-clinical';
import {
  isMarkable,
  REFUSED_OUTSIDE,
  useOutsideRefusal,
  useOutsideWords,
} from '../hooks/use-outside';
import { OUTSIDE_REASONS, outsideSchema, type OutsideValues } from '../schemas';
import type { Order, OutsideMark } from '../types';

/** The mark as it reads on a screen: an icon beside the words, never colour alone. */
export function OutsideStatus({ mark }: { mark: OutsideMark }) {
  const words = useOutsideWords();
  return (
    <span className="inline-flex items-start gap-1.5 font-medium">
      <PackageCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="break-words">{words(mark)}</span>
    </span>
  );
}

/**
 * Asks why an order was got outside the hospital (#1263), and marks it. Shown in place, with
 * `data-panel-heading` for the panel's focus. A refusal leaves nothing more to send.
 */
export function OutsideForm({
  order,
  onClose,
  onMarked,
}: {
  order: Order;
  onClose: () => void;
  onMarked: () => void;
}) {
  const { t } = useTranslation('clinical');
  const mark = useMarkOutside(order.encounterId);
  const form = useZodForm(outsideSchema, { reason: '' });
  const failure = useOutsideRefusal(mark.error);
  const refused =
    isApiError(mark.error) && REFUSED_OUTSIDE[mark.error.serverCode ?? ''] !== undefined;
  // Started, cancelled or marked meanwhile, as the list read again says: nothing to send.
  const settled = refused || (!isMarkable(order) && !mark.isPending && !mark.isSuccess);
  const buttons = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (settled) focusIfLost(buttons.current?.querySelector('button'));
  }, [settled]);
  return (
    <div className="flex flex-col gap-3 rounded-md border p-3">
      <h3 data-panel-heading tabIndex={-1} className="font-semibold outline-none">
        {t('outside.heading', { name: order.itemName ?? '' })}
      </h3>
      <p className="text-sm">{t('outside.explain')}</p>
      <Form
        form={form}
        onSubmit={({ reason }) => mark.mutate({ order, reason }, { onSuccess: onMarked })}
      >
        <SelectField<OutsideValues>
          name="reason"
          label={t('outside.reasonLabel', { name: order.itemName ?? '' })}
          required
          placeholder={t('outside.choose')}
          options={OUTSIDE_REASONS.map((reason) => ({
            value: reason,
            label: t(`outside.reason.${reason}`),
          }))}
        />
        {(failure || settled) && (
          <p role="alert" className="text-sm text-destructive">
            {failure ?? t('outside.refused.changed')}
          </p>
        )}
        <div ref={buttons} className="flex flex-wrap gap-2">
          {!settled && <SubmitButton pending={mark.isPending}>{t('outside.submit')}</SubmitButton>}
          <Button type="button" variant="outline" onClick={onClose}>
            {t(settled ? 'orders.close' : 'orders.keep')}
          </Button>
        </div>
      </Form>
    </div>
  );
}
