import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@/tenancy';
import type { MarOrder } from '../types';

export type Mark = NonNullable<MarOrder['obtainedOutside']>;

/** A medicine got outside the hospital (#1264) in words: how much, why, when and by whom. */
export function useOutsideWords() {
  const { t } = useTranslation('nursing');
  const format = useFormatters();
  return useCallback(
    (mark: Mark) => {
      const values = {
        reason: t(`mar.outside.reason.${mark.reason}`),
        name: mark.markedByName,
        time: format.dateTime(mark.markedAt),
      };
      return mark.quantity === undefined
        ? t('mar.outside.status', values)
        : t('mar.outside.statusUnits', { ...values, count: mark.quantity });
    },
    [t, format],
  );
}
