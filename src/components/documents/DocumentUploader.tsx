import { useRef, useState } from 'react';
import { FileText, Loader2, Upload } from 'lucide-react';
import { Button } from '@/src/components/ui/button';
import { civicApi } from '@/src/lib/api/civicApi';
import { syntheticServicePdf } from '@/src/data/syntheticPassport';
import { useI18n } from '@/src/lib/i18n';
import { cn } from '@/src/lib/utils';
import type { UploadedDocument } from '@/src/types';

export function DocumentUploader({ sessionId, serviceId, requirementId, onDocumentAnalyzed, onBusyChange }: {
  sessionId: string;
  serviceId: string;
  requirementId: string;
  onDocumentAnalyzed: (doc: UploadedDocument) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [consent, setConsent] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();

  async function analyze(file: Blob) {
    if (busy.current) return;
    if (!consent) {
      setFeedback({ text: 'Confirm synthetic document consent before analysis.', error: true });
      return;
    }
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.type) || !file.size || file.size > 4 * 1024 * 1024) {
      setFeedback({ text: 'Choose a nonempty PDF, JPEG or PNG file up to 4 MiB.', error: true });
      return;
    }
    busy.current = true;
    onBusyChange(true);
    setUploading(true);
    setFeedback(undefined);
    try {
      const document = await civicApi.analyze(sessionId, serviceId, requirementId, file);
      onDocumentAnalyzed(document);
      setFeedback({ text: 'Analysis finished. Review the checklist result before proceeding.', error: false });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : 'Analysis failed. Try again.', error: true });
    } finally {
      busy.current = false;
      onBusyChange(false);
      setUploading(false);
    }
  }

  return <div className="space-y-4">
    <label className="flex items-start gap-3 rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-900">
      <input type="checkbox" checked={consent} disabled={uploading} onChange={(event) => setConsent(event.target.checked)} className="mt-1" />
      <span>I confirm this file contains fictional information only and agree to its processing by Google Gemini. Use a built-in sample or a synthetic file. Keep real identity documents out of this demo.</span>
    </label>
    <div className={cn('rounded-xl border border-dashed p-5 text-center', dragging ? 'border-blue-600 bg-blue-50 dark:bg-blue-950' : 'border-slate-300 dark:border-slate-700')}
      onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        const file = event.dataTransfer.files[0];
        if (file) void analyze(file);
      }}>
      <Upload className="mx-auto mb-2 h-6 w-6 text-slate-500" aria-hidden="true" />
      <p className="text-sm font-medium">Drop a synthetic PDF, JPEG or PNG here</p>
      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">Up to 4 MiB per file</p>
      <input ref={input} type="file" aria-label="Choose synthetic document" accept="application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png" className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void analyze(file);
        }} />
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <Button size="sm" variant="outline" disabled={uploading || !consent} onClick={() => input.current?.click()}>
          <FileText className="h-4 w-4" aria-hidden="true" /> {t('workflow.chooseFile')}
        </Button>
        {(['complete', 'incomplete', 'unreadable'] as const).map((variant) =>
          <Button key={variant} size="sm" variant="secondary" disabled={uploading || !consent}
            onClick={() => void analyze(new Blob([syntheticServicePdf(requirementId, variant)], { type: 'application/pdf' }))}>
            {t(`workflow.sample_${variant}`)}
          </Button>
        )}
        {/(?:birth-cert|birth|affidavit)$/.test(requirementId) && (
          <Button size="sm" variant="secondary" disabled={uploading || !consent}
            onClick={() => void analyze(new Blob([syntheticServicePdf(requirementId, 'inconsistent')], { type: 'application/pdf' }))}>
            {t('workflow.sample_inconsistent')}
          </Button>
        )}
      </div>
      {uploading && <p role="status" className="mt-4 flex items-center justify-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Gemini is analyzing the document…</p>}
      {feedback && <p role={feedback.error ? 'alert' : 'status'} className={cn('mt-4 text-sm', feedback.error && 'text-red-700 dark:text-red-300')}>{feedback.text}</p>}
    </div>
  </div>;
}
