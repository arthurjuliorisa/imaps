'use client';
import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Paper, Stack, Typography } from '@mui/material';
import { CloudUpload as CloudUploadIcon, CheckCircle as CheckCircleIcon, Download as DownloadIcon } from '@mui/icons-material';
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
    <DialogContent dividers><Stack spacing={3} sx={{ textAlign: 'left' }}>
      <Typography variant="body2" color="text.secondary">One data sheet, up to 1,000 rows / 100 receipts. Use text cells and exact decimal strings. Preview reserves no reference; Confirm uses exactly the reviewed IDs.</Typography>
      <Button startIcon={<DownloadIcon />} sx={{ alignSelf: 'flex-start' }} href="/api/customs/capital-goods-incoming/import/template">Download template</Button>
      <Paper variant="outlined" sx={{ p: 4, textAlign: 'center', border: '2px dashed', borderColor: 'divider', bgcolor: 'background.paper', transition: 'all 0.2s', '&:hover': { bgcolor: 'action.hover', borderColor: 'primary.main' }, '&:focus-within': { borderColor: 'primary.main' } }}>
        {file ? <CheckCircleIcon sx={{ fontSize: 48, color: 'success.main', mb: 2 }} /> : <CloudUploadIcon sx={{ fontSize: 48, color: 'text.secondary', mb: 2 }} />}
        <Typography variant="body1" fontWeight={file ? 'bold' : undefined} color={file ? 'text.primary' : 'text.secondary'} gutterBottom sx={{ overflowWrap: 'anywhere' }}>{file ? file.name : 'Select your Capital Goods IN Excel file'}</Typography>
        {file && <Typography variant="body2" color="text.secondary">{(file.size / 1024).toFixed(2)} KB</Typography>}
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1, mb: 2 }}>Supported format: .xlsx</Typography>
        <Box component="input" type="file" aria-label="Capital Goods IN Excel file" accept=".xlsx" disabled={busy} sx={{ maxWidth: '100%' }} onChange={e => { setFile(e.target.files?.[0]); setPreview(undefined); setError(''); }} />
      </Paper>
      {error && <Alert severity="error">{error}</Alert>}
      {preview?.errors.map((e, i) => <Alert severity="error" key={i}>Row {e.row}: {e.code}</Alert>)}
      {preview?.receipts.map(r => <details key={r.group}><summary>{r.group}: {r.reference} (rows {r.rows.join(', ')})</summary><ReceiptDetails receipt={r.receipt} /></details>)}
    </Stack></DialogContent><DialogActions sx={{ px: 3, py: 2 }}><Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button variant="outlined" onClick={() => run(false)} disabled={busy || !file}>Preview</Button>
      <Button variant="contained" startIcon={busy ? <CircularProgress size={20} /> : <CloudUploadIcon />} onClick={() => run(true)} disabled={busy || !preview || !!preview.errors.length}>{busy ? 'Processing…' : 'Confirm exact receipts'}</Button>
    </DialogActions></Dialog>;
}
