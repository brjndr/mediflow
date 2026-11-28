import { useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessageKey, isApiError } from '@/shared/api';
import { focusIfLost } from '@/shared/lib/focus';
import { Button } from '@/shared/ui/button';
import { Form, SelectField, SubmitButton, useZodForm } from '@/shared/ui/form';
import { useMarkOutside } from '../hooks/use-pharmacy';
import { OUTSIDE_REASONS, outsideSchema, remainingOf, type OutsideValues } from '../schemas';
import type { PharmacyLine } from '../types';

/** Refusals the person can do nothing about on this form, in words of their own. */
const REFUSED: Record<string, string> = {
  already_marked: 'outside.refused.alreadyMarked',
  conflict: 'outside.refused.conflict',
  invalid_transition: 'dispense.refused.closed',
  order_not_found: 'dispense.refused.gone',
};

/**
 * Marking a medication line not finished as got outside the hospital (#1264), with a reason from
 * the list. Of a line partly dispensed, only what is left is marked. Shown in place, with
 * `data-panel-heading` for the panel's focus.
 */
export function MarkOutside({
  prescriptionId,
  line,
  onClose,
  onMarked,
}: {
  prescriptionId: string;
  line: PharmacyLine;
  onClose: () => void;
  onMarked: () => void;
}) {
  const { t } = useTranslation('pharmacy');
  const { t: tCommon } = useTranslation();
  const mark = useMarkOutside(prescriptionId);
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
  const left = remainingOf(line);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 rounded-md border p-3">
      <h2 id={headingId} data-panel-heading tabIndex={-1} className="font-semibold outline-none">
        {t('outside.heading', { item: line.itemName })}
      </h2>
      <p className="text-sm">
        {line.dispensedQuantity === 0
          ? t('outside.explain')
          : left === null
            ? t('outside.explainOpen')
            : t('outside.explainRest', { count: left })}
      </p>
      <Form
        form={form}
        onSubmit={({ reason }) => mark.mutate({ line, reason }, { onSuccess: onMarked })}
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
