'use client';

import { useEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import type { ScrapDirection } from './scrap-document-number';

/** Request tokens also distinguish closing/reopening the same date and company. */
export class ScrapNumberDraft {
  value = '';
  suggestion = '';
  intent: 'automatic' | 'manual' = 'automatic';
  private token = 0;
  reset() {
    this.token++;
    this.value = this.suggestion = '';
    this.intent = 'automatic';
  }
  begin() {
    this.suggestion = '';
    if (this.intent === 'automatic') this.value = '';
    return ++this.token;
  }
  accept(token: number, suggestion: string) {
    if (token !== this.token) return;
    this.suggestion = suggestion;
    if (this.intent === 'automatic') this.value = suggestion;
  }
  change(text: string) {
    this.intent = text.trim() ? 'manual' : 'automatic';
    this.value = this.intent === 'manual' ? text : this.suggestion;
  }
}

export function useScrapDocumentNumber(open: boolean, direction: ScrapDirection, date: string | undefined) {
  const { data: session } = useSession();
  const company = session?.user?.companyCode;
  const context = `${open}:${company}:${direction}:${date}`;
  const contextRef = useRef(context);
  contextRef.current = context;
  const draft = useRef(new ScrapNumberDraft()).current;
  const [, render] = useState(0);
  const [pending, setPending] = useState(false);
  const [previewError, setPreviewError] = useState('');

  useEffect(() => {
    draft.reset();
    render(version => version + 1);
  }, [open, company, draft]);

  useEffect(() => {
    if (!open || !date || !company) { setPending(false); return; }
    const controller = new AbortController();
    let active = true;
    const token = draft.begin();
    setPending(true);
    setPreviewError('');
    fetch(`/api/customs/scrap-transactions/next-document-number?direction=${direction}&date=${encodeURIComponent(date)}`, { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Unable to preview Document Number');
        if (!active || contextRef.current !== context) return;
        draft.accept(token, result.documentNumber);
        render(version => version + 1);
      })
      .catch(error => {
        if (active && contextRef.current === context) setPreviewError(`${error.message}. A number will be allocated when saving.`);
      })
      .finally(() => { if (active && contextRef.current === context) setPending(false); });
    return () => { active = false; controller.abort(); };
  }, [open, company, direction, date, context, draft]);

  return {
    value: draft.value, intent: draft.intent, pending, previewError,
    change(text: string) {
      draft.change(text);
      render(version => version + 1);
    },
  };
}
