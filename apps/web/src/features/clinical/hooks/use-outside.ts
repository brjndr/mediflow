import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useFeatureFlag } from '@/access';
import { errorMessageKey, isApiError } from '@/shared/api';
import { useFormatters } from '@/tenancy';
import type { Order, OutsideMark } from '../types';

/** What a refused mark or undo says. */
export const REFUSED_OUTSIDE: Record<string, string> = {
  already_marked: 'outside.refused.alreadyMarked',
  already_collected: 'outside.refused.alreadyCollected',
  invalid_transition: 'outside.refused.started',
  outside_not_available: 'outside.refused.notAvailable',
  not_marked: 'outside.refused.notMarked',
  order_not_found: 'outside.refused.gone',
};

export function useOutsideRefusal(error: unknown) {
  const { t } = useTranslation('clinical');
  const { t: tCommon } = useTranslation();
  if (!error) return undefined;
  const key = isApiError(error) ? REFUSED_OUTSIDE[error.serverCode ?? ''] : undefined;
  return key ? t(key) : tCommon(errorMessageKey(error));
}

/** The mark in words: why, when and by whom. */
export function useOutsideWords() {
  const { t } = useTranslation('clinical');
  const format = useFormatters();
  return useCallback(
    (mark: OutsideMark) => {
      const values = {
        reason: t(`outside.reason.${mark.reason}`),
        name: mark.markedByName,
        time: format.dateTime(mark.markedAt),
      };
      // The remainder of a medicine partly dispensed here (#1264).
      return mark.quantity === undefined
        ? t('outside.status', values)
        : t('outside.statusUnits', { ...values, count: mark.quantity });
    },
    [t, format],
  );
}

/**
 * Whether orders of this type can be marked from the consultation at all: never a diet order, and
 * not imaging while radiology is switched on (#1265).
 */
export function useCanMarkType(type: Order['type']): boolean {
  const radiology = useFeatureFlag('radiology');
  if (type === 'diet') return false;
  if (type === 'imaging') return !radiology;
  return true;
}

/** Not started and not yet marked. */
export const isMarkable = (order: Order) =>
  !order.obtainedOutside && (order.status === 'placed' || order.status === 'accepted');
