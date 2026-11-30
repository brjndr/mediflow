import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useDocumentLink } from '@/features/documents';
import { errorMessageKey, isApiError } from '@/shared/api';
import { Button } from '@/shared/ui/button';
import { Dialog } from '@/shared/ui/dialog';
import {
  Form,
  SelectField,
  TextField,
  useFieldRows,
  useFieldValue,
  useZodForm,
} from '@/shared/ui/form';
import { useTranscribe } from '../hooks/use-records';
import {
  DIAGNOSIS_KINDS,
  MAX_DIAGNOSES,
  transcribeFormSchema,
  type TranscribeFormValues,
} from '../schemas';
import type { OpdSheetToType } from '../types';

const REFUSED: Record<string, string> = {
  already_recorded: 'sheets.errors.recorded',
  sheet_not_readable: 'sheets.errors.sheet',
};
const FORM_ID = 'transcribe-form';
const EMPTY = { text: '', kind: 'final' } as const;

/** The sheet to read: chosen when there are several pages, and opened through a signed link. */
function SheetPicker({ sheets }: { sheets: OpdSheetToType['sheets'] }) {
  const { t } = useTranslation('records');
  const { t: tCommon } = useTranslation();
  const chosen = useFieldValue('documentId') as string;
  const link = useDocumentLink();
  return (
    <div className="flex flex-col gap-2">
      <SelectField<TranscribeFormValues>
        name="documentId"
        label={t('sheets.sheet')}
        required
        options={sheets.map((sheet, index) => ({
          value: sheet.documentId,
          label: t('sheets.sheetName', { number: index + 1, title: sheet.title }),
        }))}
      />
      <Button
        type="button"
        variant="outline"
        className="self-start"
        aria-busy={link.isPending}
        onClick={() => {
          if (link.isPending) return;
          link.mutate(chosen, {
            onSuccess: (url) => window.open(url, '_blank', 'noopener,noreferrer'),
          });
        }}
      >
        {t('sheets.open')}
      </Button>
      {link.error && (
        <p role="alert" className="text-sm text-destructive">
          {tCommon(errorMessageKey(link.error))}
        </p>
      )}
    </div>
  );
}

function DiagnosisRows() {
  const { t } = useTranslation('records');
  const rows = useFieldRows('diagnoses');
  const add = useRef<HTMLDivElement>(null);
  const full = rows.keys.length >= MAX_DIAGNOSES;
  return (
    <>
      {rows.keys.map((key, index) => (
        <fieldset key={key} className="flex flex-col gap-3 rounded-lg border p-3">
          <legend className="px-1 text-sm font-medium">
            {t('sheets.diagnosis', { number: index + 1 })}
          </legend>
          <TextField<TranscribeFormValues>
            name={`diagnoses.${index}.text`}
            label={t('sheets.text', { number: index + 1 })}
            required
          />
          <SelectField<TranscribeFormValues>
            name={`diagnoses.${index}.kind`}
            label={t('sheets.kind', { number: index + 1 })}
            options={DIAGNOSIS_KINDS.map((kind) => ({
              value: kind,
              label: t(`sheets.kinds.${kind}`),
            }))}
          />
          {rows.keys.length > 1 && (
            <Button
              type="button"
              variant="outline"
              className="self-start"
              onClick={() => {
                // The button goes with its row.
                add.current?.querySelector('button')?.focus();
                rows.remove(index);
              }}
            >
              {t('sheets.remove', { number: index + 1 })}
            </Button>
          )}
        </fieldset>
      ))}
      <div ref={add} className="self-start">
        <Button
          type="button"
          variant="outline"
          aria-disabled={full || undefined}
          onClick={() => rows.add(EMPTY)}
        >
          {t('sheets.add')}
        </Button>
      </div>
    </>
  );
}

/**
 * Types in the diagnoses of a paper visit from its scanned OPD sheet (#1308): the words as the
 * doctor wrote them, saved together. Codes are given afterwards, in the coding queue.
 */
export function TranscribeDialog({
  visit,
  onClose,
  onTyped,
}: {
  visit: OpdSheetToType;
  onClose: () => void;
  onTyped: () => void;
}) {
  const { t } = useTranslation('records');
  const { t: tCommon } = useTranslation();
  const transcribe = useTranscribe(visit.encounterId);
  const form = useZodForm(transcribeFormSchema, {
    documentId: visit.sheets[0]?.documentId ?? '',
    diagnoses: [{ ...EMPTY }],
  });

  const submit = async (values: TranscribeFormValues) => {
    if (transcribe.isPending) return;
    try {
      await transcribe.mutateAsync(values);
      onTyped();
    } catch {
      // Said below, from the mutation state.
    }
  };

  const code = isApiError(transcribe.error) ? transcribe.error.serverCode : undefined;
  const failure = transcribe.error
    ? code !== undefined && REFUSED[code]
      ? t(REFUSED[code])
      : tCommon(errorMessageKey(transcribe.error))
    : undefined;

  return (
    <Dialog
      open
      onOpenChange={(next) => !next && onClose()}
      title={t('sheets.dialogTitle', { name: visit.patientName })}
      description={t('sheets.dialogDescription')}
      closeLabel={t('close')}
      busy={transcribe.isPending}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form={FORM_ID} aria-busy={transcribe.isPending}>
            {transcribe.isPending ? t('sheets.saving') : t('sheets.save')}
          </Button>
        </>
      }
    >
      <Form form={form} id={FORM_ID} onSubmit={submit}>
        <SheetPicker sheets={visit.sheets} />
        <DiagnosisRows />
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
      </Form>
    </Dialog>
  );
}
