import { useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessageKey, isApiError } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { Form, SelectField, SubmitButton, useZodForm } from '@/shared/ui/form';
import { useMarkOutside } from '../hooks/use-lab';
import { OUTSIDE_REASONS, outsideSchema, type OutsideValues } from '../schemas';
import type { LabWorkItem } from '../types';

/** Refusals the person can do nothing about on this form, in words of their own. */
const REFUSED: Record<string, string> = {
  already_marked: 'outside.refused.alreadyMarked',
  already_collected: 'outside.refused.alreadyCollected',
  invalid_transition: 'outside.refused.notActive',
  order_not_found: 'outside.refused.gone',
};

/**
 * Marking a lab order not collected as done outside the hospital (#1263), with a reason from the
 * list. It leaves the open stages and nothing is charged. Shown in place, with
 * `data-panel-heading` for the panel's focus.
 */
export function MarkOutside({
  item,
  onClose,
  onMarked,
}: {
  item: LabWorkItem;
  onClose: () => void;
  onMarked: () => void;
}) {
  const { t } = useTranslation('lab');
  const { t: tCommon } = useTranslation();
  const mark = useMarkOutside();
  const form = useZodForm(outsideSchema, { reason: '' });
  const code = isApiError(mark.error) ? mark.error.serverCode : undefined;
  const refused = code !== undefined && REFUSED[code] !== undefined;
  const failure = mark.error
    ? code !== undefined && REFUSED[code]
      ? t(REFUSED[code])
      : tCommon(errorMessageKey(mark.error))
    : undefined;
  const alert = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (refused) focusIfLost(alert.current);
  }, [refused]);
  const headingId = useId();

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 rounded-md border p-3">
      <h2 id={headingId} data-panel-heading tabIndex={-1} className="font-semibold outline-none">
        {t('outside.heading', { test: item.itemName })}
      </h2>
      <p className="text-sm">{t('outside.explain', { name: item.patientName })}</p>
      <Form
        form={form}
        onSubmit={({ reason }) =>
          mark.mutate({ orderId: item.orderId, reason }, { onSuccess: onMarked })
        }
      >
        <SelectField<OutsideValues>
          name="reason"
          label={t('outside.reasonLabel')}
          required
          placeholder={t('outside.choose')}
          options={OUTSIDE_REASONS.map((reason) => ({
            value: reason,
            label: t(`outside.reason.${reason}`),
          }))}
        />
        {failure && (
          <p
            ref={alert}
            role="alert"
            tabIndex={-1}
            className="text-sm text-destructive outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {failure}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {!refused && <SubmitButton pending={mark.isPending}>{t('outside.submit')}</SubmitButton>}
          <Button type="button" variant="outline" onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      </Form>
    </section>
  );
}
