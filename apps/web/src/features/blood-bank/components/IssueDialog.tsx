import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { useEncounters } from '@/features/clinical';
import { ServiceSearch, type ServiceOption } from '@/features/services';
import { isApiError } from '@/shared/api';
import { Button } from '@/shared/ui/button';
import { Dialog } from '@/shared/ui/dialog';
import { Form, SelectField, useZodForm } from '@/shared/ui/form';
import { useFormatters } from '@/tenancy';
import type { UnitMove } from '../api';
import { useMoveUnit } from '../hooks/use-blood';
import type { BloodUnit } from '../types';
import { useFailure } from './helpers';

const issueFormSchema = z.object({ encounterId: z.string() });
type IssueFormValues = z.infer<typeof issueFormSchema>;

/**
 * Issues a reserved unit, naming the visit it goes to (#1298): the unit then holds that visit
 * while it is issued or transfused. The visit and the priced service are both optional; a service
 * is charged to the visit chosen. Mounted only for a caller who may read visits.
 */
export function IssueDialog({
  unit,
  onClose,
  onDone,
}: {
  unit: BloodUnit;
  onClose: () => void;
  onDone: (move: UnitMove) => void;
}) {
  const { t } = useTranslation('blood-bank');
  const format = useFormatters();
  const move = useMoveUnit();
  const failure = useFailure(move.error);
  const [service, setService] = useState<ServiceOption>();
  const form = useZodForm(issueFormSchema, { encounterId: '' });
  const visitId = form.watch('encounterId');
  const visits = useEncounters(
    { patientId: unit.patientId, status: '' },
    { enabled: unit.patientId !== undefined },
  );
  // Open visits first: a closed one can still be named, and says that it is.
  const options = (visits.data?.pages.flatMap((page) => page.items) ?? [])
    .filter((visit) => visit.status !== 'cancelled' && visit.patientId === unit.patientId)
    .sort((a, b) => Number(a.status !== 'open') - Number(b.status !== 'open'));

  const submit = async ({ encounterId }: IssueFormValues) => {
    const next: UnitMove = {
      unit,
      to: 'issued',
      ...(encounterId ? { encounterId } : {}),
      ...(encounterId && service ? { serviceId: service.id } : {}),
    };
    try {
      await move.mutateAsync(next);
      onDone(next);
    } catch (error) {
      // Said below, from the mutation state. What was refused is not left chosen.
      const code = isApiError(error) ? error.serverCode : undefined;
      if (code === 'unknown_service') setService(undefined);
      if (code === 'unknown_encounter') {
        form.setValue('encounterId', '');
        setService(undefined);
        void visits.refetch();
      }
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={t('issue.title', { number: unit.unitNumber })}
      description={t('issue.description')}
      closeLabel={t('close')}
      busy={move.isPending}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form="blood-issue-form" aria-disabled={move.isPending}>
            {move.isPending ? t('issue.saving') : t('issue.submit')}
          </Button>
        </>
      }
    >
      <Form form={form} id="blood-issue-form" onSubmit={submit}>
        <SelectField<IssueFormValues>
          name="encounterId"
          label={t('issue.visit')}
          placeholder={t('issue.noVisit')}
          hint={
            visits.hasNextPage
              ? t('issue.newestOnly')
              : visits.isSuccess && options.length === 0
                ? t('issue.noVisits')
                : t('issue.visitHint')
          }
          options={options.map((visit) => ({
            value: visit.id,
            label: t('issue.visitOption', {
              type: t(`issue.visitType.${visit.type}`),
              when: format.dateTime(visit.openedAt),
              status: t(`issue.visitStatus.${visit.status}`),
            }),
          }))}
        />
        {visits.isError && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-destructive">
              {t('issue.visitsFailed')}
            </p>
            <Button type="button" variant="outline" onClick={() => void visits.refetch()}>
              {t('retry')}
            </Button>
          </div>
        )}
        {visitId &&
          (service ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">{t('issue.service')}</p>
                <p className="break-words">{service.name}</p>
                <p className="text-xs text-muted-foreground">{t('issue.chargeNote')}</p>
              </div>
              <Button type="button" variant="outline" onClick={() => setService(undefined)}>
                {t('issue.noService')}
              </Button>
            </div>
          ) : (
            <ServiceSearch label={t('issue.serviceOptional')} onSelect={setService} />
          ))}
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
      </Form>
    </Dialog>
  );
}
