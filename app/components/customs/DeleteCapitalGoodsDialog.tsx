'use client';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { useToast } from '@/app/components/ToastProvider';
import type { DeletePreview, DeleteResult } from '@/lib/capital-goods-delete/contracts';
import type { CapitalGoodsTransaction } from '@/types/transaction';

const unconfirmed = 'The deletion could not be confirmed. Close this dialog and check the refreshed list before trying again.';
const unavailable = 'Unable to load this transaction. Refresh the list and try again.';

/** Deletes selected items of one IN or OUT document; selecting all of them deletes the document. */
export function DeleteCapitalGoodsDialog({ row, onClose, onDeleted }: {
  row: CapitalGoodsTransaction; onClose: () => void; onDeleted: (count: number) => void;
}) {
  const toast = useToast();
  const [preview, setPreview] = useState<DeletePreview | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // One attempt per opened dialog: a second attempt always starts from fresh data.
  const [finished, setFinished] = useState(false);
  const inFlight = useRef(false);
  const date = String(row.docDate).slice(0, 10);
  const url = `/api/customs/capital-goods-transactions/${encodeURIComponent(row.id)}`;

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${url}?${new URLSearchParams({ date, reference: row.wmsId ?? '' })}`, { signal: controller.signal })
      .then(async response => ({ ok: response.ok, body: await response.json() }))
      .then(({ ok, body }) => {
        if (controller.signal.aborted) return;
        if (!ok) { setError(body?.message || unavailable); return; }
        const value = body as DeletePreview;
        setPreview(value);
        setSelected(value.items.filter(i => i.id === row.sourceItemId).map(i => i.id));
      })
      .catch(() => { if (!controller.signal.aborted) setError(unavailable); });
    return () => controller.abort();
  }, [url, date, row.wmsId, row.sourceItemId]);

  const items = preview?.items ?? [];
  const all = items.length > 0 && selected.length === items.length;
  const disabled = busy || finished || !!preview?.blocked;
  const toggle = (id: number) => setSelected(ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]);

  const confirm = async () => {
    if (inFlight.current || disabled || !preview || !selected.length) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const response = await fetch(url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, reference: preview.reference, version: preview.version, itemIds: selected }) });
      const body = await response.json();
      if (!response.ok) { setError(body?.message || unconfirmed); setFinished(true); return; }
      const result = body as DeleteResult;
      toast.success(result.documentDeleted ? `Document ${result.reference} deleted.` : `${result.deleted.length} item(s) deleted from ${result.reference}.`);
      onDeleted(result.deleted.length);
    } catch { setError(unconfirmed); setFinished(true); }
    finally { inFlight.current = false; setBusy(false); }
  };
  // After any attempt the list may be outdated, so closing refreshes it.
  const close = () => { if (busy) return; if (finished) onDeleted(0); else onClose(); };

  return <Dialog open onClose={close} maxWidth="md" fullWidth>
    <DialogTitle>Delete Capital Goods {row.transactionType}: {row.wmsId}</DialogTitle>
    <DialogContent><Stack spacing={2}>
      {!preview && !error && <CircularProgress size={24} aria-label="Loading transaction" />}
      {preview?.message && <Alert severity="warning">{preview.message}</Alert>}
      {error && <Alert severity="error">{error}</Alert>}
      {preview && <>
        <Typography>Select the items to delete. Selecting every item deletes the whole document.</Typography>
        <Table size="small">
          <TableHead><TableRow>
            <TableCell padding="checkbox"><Checkbox checked={all} indeterminate={selected.length > 0 && !all} disabled={disabled}
              onChange={() => setSelected(all ? [] : items.map(i => i.id))} inputProps={{ 'aria-label': 'Select all items' }} /></TableCell>
            <TableCell>Item</TableCell><TableCell>Name</TableCell><TableCell align="right">Quantity</TableCell><TableCell>UOM</TableCell>
          </TableRow></TableHead>
          <TableBody>{items.map(i => <TableRow key={i.id}>
            <TableCell padding="checkbox"><Checkbox checked={selected.includes(i.id)} disabled={disabled} onChange={() => toggle(i.id)}
              inputProps={{ 'aria-label': `Select ${i.item_code}` }} /></TableCell>
            <TableCell>{i.item_type} / {i.item_code}</TableCell><TableCell>{i.item_name}</TableCell><TableCell align="right">{i.qty}</TableCell><TableCell>{i.uom}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
        {!preview.blocked && !finished && selected.length > 0 && <Alert severity="warning">
          {all ? 'The whole document will be deleted.' : `${selected.length} of ${items.length} items will be deleted.`} Stock is recalculated and this cannot be undone from the application.
        </Alert>}
      </>}
    </Stack></DialogContent>
    <DialogActions>
      <Button onClick={close} disabled={busy}>{finished || preview?.blocked ? 'Close' : 'Cancel'}</Button>
      {!preview?.blocked && !finished && <Button variant="contained" color="error" disabled={disabled || !preview || !selected.length} onClick={confirm}>
        {busy ? 'Deleting…' : all ? 'Delete document' : 'Delete selected items'}
      </Button>}
    </DialogActions>
  </Dialog>;
}
