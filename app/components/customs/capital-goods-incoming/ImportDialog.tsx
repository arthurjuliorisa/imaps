'use client';
import { useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import { useToast } from '@/app/components/ToastProvider';
import { ReceiptDetails } from './ReceiptDialog';
import type { ReceiptInput } from '@/lib/capital-goods-incoming/contracts';
type Preview = { workbookHash: string; receipts: { group: string; reference: string; receipt: ReceiptInput; rows: number[] }[]; errors: { row: number; code: string }[] };
export function ImportDialog({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const toast = useToast(); const [file, setFile] = useState<File>(); const [preview, setPreview] = useState<Preview>(); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const run = async (confirm: boolean) => {
    if (!file || confirm && !preview) return;
    setBusy(true); setError('');
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
      let body: Blob = file;
      if (confirm) {
        const review = new TextEncoder().encode(JSON.stringify({ workbookHash: preview!.workbookHash, groups: preview!.receipts.map(r => ({ group: r.group, reference: r.reference })) }));
        if (review.byteLength > 65536) throw new Error('Review exceeds allowed size');
        const header = new Uint8Array(4); new DataView(header.buffer).setUint32(0, review.byteLength);
        body = new Blob([header, review, file]); headers['Content-Type'] = 'application/octet-stream';
      }
      const response = await fetch(`/api/customs/capital-goods-incoming/import/${confirm ? 'confirm' : 'preview'}`, { method: 'POST', headers, body });
      const result = await response.json(); if (!response.ok) throw new Error(result.code || 'Import failed');
      if (confirm) { toast.success('Receipts saved. Check stock status before Send.'); onSuccess(); onClose(); setPreview(undefined); setFile(undefined); }
      else setPreview(result);
    } catch (e) { setError((e as Error).message); toast.error((e as Error).message); } finally { setBusy(false); }
  };
  return <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="md" fullWidth><DialogTitle>Import Capital Goods IN</DialogTitle>
    <DialogContent><Stack spacing={2} sx={{ textAlign: 'left' }}>
      <Typography>One data sheet, up to 1,000 rows / 100 receipts. Use text cells and exact decimal strings. Preview reserves no reference; Confirm uses exactly the reviewed IDs.</Typography>
      <Button href="/api/customs/capital-goods-incoming/import/template">Download template</Button>
      <input type="file" accept=".xlsx" disabled={busy} onChange={e => { setFile(e.target.files?.[0]); setPreview(undefined); setError(''); }} />
      {error && <Alert severity="error">{error}</Alert>}
      {preview?.errors.map((e, i) => <Alert severity="error" key={i}>Row {e.row}: {e.code}</Alert>)}
      {preview?.receipts.map(r => <details key={r.group}><summary>{r.group}: {r.reference} (rows {r.rows.join(', ')})</summary><ReceiptDetails receipt={r.receipt} /></details>)}
    </Stack></DialogContent><DialogActions><Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button onClick={() => run(false)} disabled={busy || !file}>Preview</Button>
      <Button variant="contained" onClick={() => run(true)} disabled={busy || !preview || !!preview.errors.length}>{busy ? 'Processing…' : 'Confirm exact receipts'}</Button>
    </DialogActions></Dialog>;
}
