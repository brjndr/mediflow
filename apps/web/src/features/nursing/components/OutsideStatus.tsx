import { PackageCheck } from 'lucide-react';
import { useOutsideWords, type Mark } from '../hooks/use-outside-words';

/** The same with an icon beside the words, never colour alone. */
export function OutsideStatus({ mark }: { mark: Mark }) {
  const words = useOutsideWords();
  return (
    <span className="inline-flex items-start gap-1.5 text-sm font-medium">
      <PackageCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="break-words">{words(mark)}</span>
    </span>
  );
}
