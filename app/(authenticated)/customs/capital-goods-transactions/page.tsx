'use client';

import { OutgoingStatus, outgoingTuple, outgoingKey, useOutgoingStatuses } from '@/app/components/customs/capital-goods-outgoing/OutgoingStatus';
import { ReceiptDialog } from '@/app/components/customs/capital-goods-incoming/ReceiptDialog';
import { ImportDialog as IncomingImportDialog } from '@/app/components/customs/capital-goods-incoming/ImportDialog';
import { ReceiptStatus, receiptKey, receiptTuple, useReceiptStatuses } from '@/app/components/customs/capital-goods-incoming/ReceiptStatus';

import { reportingUomPdfColumns } from '@/lib/customs/reporting-uom-columns';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSession } from 'next-auth/react';
import { Box, Stack, Button, CircularProgress, Typography, TextField, InputAdornment, IconButton, Tooltip, Alert, Chip } from '@mui/material';
import {
  AddCircleOutline as AddIcon,
  RemoveCircleOutline as RemoveIcon,
  UploadFile as UploadFileIcon,
  Search as SearchIcon,
  Edit as EditIcon,
  Delete as DeleteIcon
} from '@mui/icons-material';
import { DataGrid, GridColDef, GridRenderCellParams } from '@mui/x-data-grid';
import { ReportLayout } from '@/app/components/customs/ReportLayout';
import { DateRangeFilter } from '@/app/components/customs/DateRangeFilter';
import { ExportButtons } from '@/app/components/customs/ExportButtons';
import { AddOutCapitalGoodsDialog } from '@/app/components/customs/AddOutCapitalGoodsDialog';
import { ImportCeisaExcelDialog } from '@/app/components/customs/ImportCeisaExcelDialog';
import { EditCapitalGoodsTransactionDialog } from '@/app/components/customs/EditCapitalGoodsTransactionDialog';
import { DeleteCapitalGoodsDialog } from '@/app/components/customs/DeleteCapitalGoodsDialog';
import { isLegacyManualReference } from '@/lib/capital-goods-delete/contracts';
import { useToast } from '@/app/components/ToastProvider';
import { exportToExcel, exportToPDF, formatDate } from '@/lib/exportUtils';
import { formatQty } from '@/lib/utils/format';
import type { CapitalGoodsTransaction } from '@/types/transaction';

// Presentation only: companyType comes from the existing OUT batch for this transacting company.
function CapitalGoodsStatusBadge({ dimension, value, companyType, loading, stale = false }: {
  dimension: 'transaction' | 'insw';
  value?: { locked: boolean; send: import('@/lib/capital-goods-incoming/contracts').SendState; observedHttp?: number | null; reason?: string | null };
  companyType?: string; loading: boolean; stale?: boolean;
}) {
  let label = 'Not Available';
  let color: 'default' | 'success' | 'warning' | 'error' = 'default';
  let explanation = 'Status evidence is unavailable for this record.';
  if (dimension === 'transaction' && value) {
    const submitted = companyType === 'BZ' && value.locked && value.send === 'NONE';
    label = submitted ? 'Locked · Submitted' : value.locked ? 'Locked' : 'Open';
    color = submitted ? 'success' : 'default';
    explanation = submitted ? 'Submitted locally and locked; no INSW transmission occurs.' : 'Transaction lock status; a lock does not confirm INSW delivery.';
  } else if (dimension === 'insw' && companyType === 'BZ') {
    label = 'Not Applicable';
    explanation = 'BZ transactions are submitted locally without INSW transmission.';
  } else if (dimension === 'insw' && value) {
    explanation = 'Delivery evidence from the latest loaded status. Review uncertain outcomes in INSW Logs.';
    if (value.send === 'SUCCESS') { label = 'Sent'; color = 'success'; }
    else if (value.send === 'REJECTED' || value.send === 'UNKNOWN' && typeof value.observedHttp === 'number' && value.observedHttp >= 400 && value.observedHttp <= 599) { label = 'Failed'; color = 'error'; }
    else if (value.send === 'PREP_FAILED') { label = 'Preparation Failed'; color = 'error'; }
    else if (value.send === 'CLAIMED' || value.send === 'FROZEN') { label = value.reason === 'DELIVERY_REVIEW_REQUIRED' ? 'Unconfirmed' : 'Processing'; color = 'warning'; }
    else if (value.send === 'NONE' && !value.locked && companyType === 'SEZ' && !value.reason?.includes('HISTORY')) { label = 'Not Sent'; }
    else { label = 'Unconfirmed'; color = 'warning'; }
  } else if (loading) {
    label = 'Loading…'; explanation = 'Loading status evidence.';
  }
  if (stale) { label = 'Status Unavailable'; color = 'warning'; explanation = 'Displayed evidence is stale. Refresh status before another action.'; }
  return <Tooltip title={explanation}><Chip label={label} size="small" color={color} variant="outlined"
    aria-label={`${dimension === 'transaction' ? 'Transaction Status' : 'INSW Status'}: ${label}. ${explanation}`}
    sx={{ maxWidth: '100%', height: 28, '& .MuiChip-label': { px: 1, overflow: 'visible' } }} /></Tooltip>;
}

export default function CapitalGoodsTransactionsPage() {
  const toast = useToast();
  const { data: session } = useSession();

  const now = new Date();

  // Check if user is admin
  const isAdmin = (session?.user as any)?.role === 'ADMIN' || (session?.user as any)?.role === 'SUPER_ADMIN';

  const [startDate, setStartDate] = useState(now.toISOString().split('T')[0]);
  const [endDate, setEndDate] = useState(now.toISOString().split('T')[0]);
  const [data, setData] = useState<CapitalGoodsTransaction[]>([]);
  const [incomingOpen, setIncomingOpen] = useState(false);
  const [incomingImportOpen, setIncomingImportOpen] = useState(false);
  const company = session?.user.companyCode ?? '';
  const incomingStatus = useReceiptStatuses(data, company);
  const outgoingStatus = useOutgoingStatuses(data, company);
  const listGeneration = useRef(0);

  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [paginationModel, setPaginationModel] = useState({
    page: 0,
    pageSize: 10,
  });
  const [rowCount, setRowCount] = useState(0);
  const [addOutDialogOpen, setAddOutDialogOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [selectedTransaction, setSelectedTransaction] = useState<CapitalGoodsTransaction | null>(null);
  const listScope = JSON.stringify([company, startDate, endDate, paginationModel.page, paginationModel.pageSize, searchQuery]);
  const activeListScope = useRef(listScope);
  activeListScope.current = listScope;

  const outgoingFor = (row: CapitalGoodsTransaction | null) => {
    const t = row && outgoingTuple(row);
    return t ? outgoingStatus.receipts.get(`${t.id}/${t.outgoing_date}/${t.reference}`) : undefined;
  };
  const selectedOutgoing = outgoingFor(selectedTransaction);
  const [deleteRow, setDeleteRow] = useState<CapitalGoodsTransaction | null>(null);
  // Presentation only: the server checks permission, lock, history and stock again.
  const deletable = (row: CapitalGoodsTransaction) => {
    if (row.transactionType === 'IN') {
      const t = receiptTuple(row);
      const value = t ? incomingStatus.receipts.get(`${t.id}/${t.incoming_date}/${t.reference}`) : undefined;
      if (value) return value.actions.delete && !incomingStatus.stale.has(receiptKey(value));
      return incomingStatus.loaded && incomingStatus.canDelete && isLegacyManualReference('IN', row.wmsId ?? '');
    }
    const value = outgoingFor(row);
    if (value) return value.actions.delete && !outgoingStatus.stale.has(outgoingKey(value));
    return outgoingStatus.loaded && outgoingStatus.canDelete && isLegacyManualReference('OUT', row.wmsId ?? '');
  };

  const columns: GridColDef[] = [
    {
      field: 'no',
      headerName: 'No',
      width: 50,
      valueGetter: (value, row, column, apiRef) => {
        const rowIndex = apiRef.current.getRowIndexRelativeToVisibleRows(row.id);
        return paginationModel.page * paginationModel.pageSize + rowIndex + 1;
      },
    },
    {
      field: 'companyName',
      headerName: 'Company Name',
      flex: 1,
      minWidth: 160,
      cellClassName: 'capital-goods-description',
    },
    { field: 'transactionDate', headerName: 'Transaction Date', width: 120,
      valueFormatter: value => value ? formatDate(value) : '' },
    { field: 'transactionType', headerName: 'Type', width: 70 },
    { field: 'wmsId', headerName: 'Document Number', minWidth: 180, flex: 1 },
    // docNumber retains its existing API/export meaning: stored evidence.
    { field: 'docNumber', headerName: 'Evidence Number', minWidth: 140, flex: 1 },
    { field: 'itemCode', headerName: 'Item Code', width: 110 },
    { field: 'itemName', headerName: 'Item Name', minWidth: 180, flex: 1, cellClassName: 'capital-goods-description' },
    { field: 'quantity', headerName: 'Quantity', width: 100, type: 'number', align: 'right', headerAlign: 'right',
      valueGetter: (_value, row) => row.transactionType === 'IN' ? row.inQty : row.outQty,
      valueFormatter: value => formatQty(value || 0) },
    { field: 'unit', headerName: 'UOM', width: 70 },
    ...(['transaction', 'insw'] as const).map(dimension => ({
      field: `${dimension}Status`, headerName: dimension === 'transaction' ? 'Transaction Status' : 'INSW Status',
      width: dimension === 'transaction' ? 190 : 180, sortable: false, filterable: false,
      renderCell: ({ row }: GridRenderCellParams) => {
        const tuple = receiptTuple(row);
        const candidate = tuple ? incomingStatus.receipts.get(`${tuple.id}/${tuple.incoming_date}/${tuple.reference}`) : outgoingFor(row);
        const value = candidate && String(candidate.company) === company ? candidate : undefined;
        const key = value ? `${value.company}/${value.id}/${value.date}/${value.reference}` : '';
        const status = row.transactionType === 'IN' ? incomingStatus : outgoingStatus;
        return <CapitalGoodsStatusBadge dimension={dimension} value={value} companyType={outgoingStatus.companyType}
          loading={!status.loaded && !status.error} stale={status.stale.has(key)} />;
      },
    })),
    {
      field: 'actions',
      headerName: 'Actions',
      width: 370,
      sortable: false,
      filterable: false,
      align: 'center',
      headerAlign: 'center',
      renderCell: (params: GridRenderCellParams) => (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
          {(() => {
            const t = receiptTuple(params.row);
            const value = t ? incomingStatus.receipts.get(`${t.id}/${t.incoming_date}/${t.reference}`) : undefined;
            return value && String(value.company) === company ? <ReceiptStatus key={`${receiptKey(value)}/${value.version}`} value={value} stale={incomingStatus.stale.has(receiptKey(value))} invalidate={incomingStatus.invalidate} refresh={incomingStatus.refresh} onSuccess={() => { void fetchData(); }} /> : null;
          })()}
          {(() => {
            const value = outgoingFor(params.row);
            return value ? <OutgoingStatus key={outgoingKey(value)} value={value} stale={outgoingStatus.stale.has(outgoingKey(value))}
              invalidate={outgoingStatus.invalidate} refresh={outgoingStatus.refresh} onEdit={() => handleEdit(params.row)} /> : null;
          })()}
          {isAdmin && params.row.transactionType === 'OUT' && outgoingStatus.loaded && !outgoingFor(params.row) && (
            <>
              <Tooltip title="Edit">
                <IconButton
                  size="small"
                  sx={{ width: 36, height: 36 }}
                  color="primary"
                  onClick={() => handleEdit(params.row)}
                >
                  <EditIcon fontSize="small" />
                </IconButton>
              </Tooltip>

            </>
          )}
          {deletable(params.row) && (
            <Tooltip title="Delete">
              <IconButton size="small" sx={{ width: 36, height: 36 }} color="error" aria-label="Delete" onClick={() => setDeleteRow(params.row)}>
                <DeleteIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      ),
    },
  ];

  const fetchData = useCallback(async () => {
    if (activeListScope.current !== listScope) return;
    const generation = ++listGeneration.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({
        startDate,
        endDate,
        page: String(paginationModel.page + 1),
        pageSize: String(paginationModel.pageSize),
        ...(searchQuery.trim() && { search: searchQuery.trim() }),
      });

      const response = await fetch(`/api/customs/capital-goods-transactions?${params}`);

      if (!response.ok) {
        throw new Error('Failed to fetch data');
      }

      const result = await response.json();
      if (generation !== listGeneration.current || activeListScope.current !== listScope) return;
      setData(result.data || []);
      setRowCount(result.pagination?.totalRecords || 0);
    } catch (error) {
      if (generation !== listGeneration.current || activeListScope.current !== listScope) return;
      console.error('Error fetching capital goods transactions:', error);
      toast.error('Failed to load capital goods transaction data');
      setData([]);
      setRowCount(0);
    } finally {
      if (generation === listGeneration.current && activeListScope.current === listScope) setLoading(false);
    }
  }, [listScope, startDate, endDate, paginationModel.page, paginationModel.pageSize, searchQuery, toast]);

  useEffect(() => {
    fetchData();
    return () => { listGeneration.current++; };
  }, [fetchData]);

  const handleAddOut = () => {
    setAddOutDialogOpen(true);
  };

  const handleImportExcel = () => {
    setImportDialogOpen(true);
  };

  const handleDialogSuccess = () => {
    fetchData();
  };

  const handleDeleted = (count: number) => {
    setDeleteRow(null);
    // Do not stay on a page that the deletion emptied.
    if (count >= data.length && paginationModel.page > 0) setPaginationModel(prev => ({ ...prev, page: prev.page - 1 }));
    else fetchData();
  };

  const handleEdit = (transaction: CapitalGoodsTransaction) => {
    setSelectedTransaction(transaction);
    setEditDialogOpen(true);
  };

  const handleSearchChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(event.target.value);
    setPaginationModel((prev) => ({ ...prev, page: 0 }));
  };

  const handleStartDateChange = (value: string) => {
    setStartDate(value);
    setPaginationModel((prev) => ({ ...prev, page: 0 }));
  };

  const handleEndDateChange = (value: string) => {
    setEndDate(value);
    setPaginationModel((prev) => ({ ...prev, page: 0 }));
  };

  const handleExportExcel = () => {
    const exportData = data.map((row, index) => ({
      No: index + 1,
      'Company Name': row.companyName,
      'Type': row.transactionType,
      'Doc Type': row.docType || '-',
      'Nomor Pendaftaran': row.ppkekNumber,
      'Reg Date': formatDate(row.regDate),
      'Doc Number': row.docNumber,
      'Doc Date': formatDate(row.docDate),
      'Transaction Date': formatDate(row.transactionDate),
      'Recipient Name': row.recipientName,
      'Item Type': row.itemType,
      'Item Code': row.itemCode,
      'Item Name': row.itemName,
      'Unit': row.unit,
      'In': row.inQty,
      'Out': row.outQty,
      'Currency': row.currency,
      'Value Amount': row.valueAmount,
    }));

    exportToExcel(
      exportData,
      `Transaksi_Barang_Modal_${startDate}_${endDate}`,
      'Capital Goods Transactions'
    );
  };

  const handleExportPDF = () => {
    const exportData = data.map((row, index) => ({
      no: index + 1,
      companyName: row.companyName,
      transactionType: row.transactionType,
      docType: row.docType || '-',
      ppkekNumber: row.ppkekNumber,
      regDate: formatDate(row.regDate),
      docNumber: row.docNumber,
      docDate: formatDate(row.docDate),
      transactionDate: formatDate(row.transactionDate),
      recipientName: row.recipientName,
      itemType: row.itemType,
      itemCode: row.itemCode,
      itemName: row.itemName,
      unit: row.unit,
      inswUom: row.inswUom,
      inQty: (row.inQty || 0).toString(),
      outQty: (row.outQty || 0).toString(),
      currency: row.currency || '',
      valueAmount: (row.valueAmount || 0).toString(),
    }));

    const pdfColumns = [
      { header: 'No', dataKey: 'no' },
      { header: 'Company', dataKey: 'companyName' },
      { header: 'Type', dataKey: 'transactionType' },
      { header: 'Doc Type', dataKey: 'docType' },
      { header: 'Nomor Pendaftaran', dataKey: 'ppkekNumber' },
      { header: 'Reg Date', dataKey: 'regDate' },
      { header: 'Doc Number', dataKey: 'docNumber' },
      { header: 'Doc Date', dataKey: 'docDate' },
      { header: 'Transaction Date', dataKey: 'transactionDate' },
      { header: 'Recipient', dataKey: 'recipientName' },
      { header: 'Item Type', dataKey: 'itemType' },
      { header: 'Item Code', dataKey: 'itemCode' },
      { header: 'Item Name', dataKey: 'itemName' },
      { header: 'Unit', dataKey: 'unit' },
      { header: 'In', dataKey: 'inQty' },
      { header: 'Out', dataKey: 'outQty' },
      { header: 'Currency', dataKey: 'currency' },
      { header: 'Value', dataKey: 'valueAmount' },
    ];

    exportToPDF(
      exportData,
      reportingUomPdfColumns(pdfColumns),
      `Transaksi_Barang_Modal_${startDate}_${endDate}`,
      'Transaksi Barang Modal',
      `Period: ${formatDate(startDate)} - ${formatDate(endDate)}`
    );
  };

  return (
    <ReportLayout
      title="Transaksi Barang Modal"
      subtitle="Capital goods transaction records"
      actions={
        <Stack spacing={2}>
          <DateRangeFilter
            startDate={startDate}
            endDate={endDate}
            onStartDateChange={handleStartDateChange}
            onEndDateChange={handleEndDateChange}
          />
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 2 }}>
            <Stack direction="row" spacing={2}>
              <Button variant="contained" color="success" startIcon={<AddIcon />} disabled={loading || !incomingStatus.create} onClick={() => setIncomingOpen(true)}>Add IN</Button>
              <Button
                variant="contained"
                color="error"
                startIcon={<RemoveIcon />}
                onClick={handleAddOut}
                disabled={loading || !outgoingStatus.create}
              >
                Add OUT
              </Button>
              <Button variant="outlined" color="success" startIcon={<UploadFileIcon />} disabled={loading || !incomingStatus.create} onClick={() => setIncomingImportOpen(true)}>Import IN</Button>
              <Button
                variant="outlined"
                color="error"
                startIcon={<UploadFileIcon />}
                onClick={handleImportExcel}
                disabled={loading || !outgoingStatus.create}
              >
                Import OUT
              </Button>
            </Stack>
            <ExportButtons
              onExportExcel={handleExportExcel}
              onExportPDF={handleExportPDF}
              disabled={data.length === 0 || loading}
            />
          </Box>
        </Stack>
      }
    >
      {incomingStatus.error && <Alert severity="error">{incomingStatus.error}</Alert>}
      {outgoingStatus.error && <Alert severity="error">{outgoingStatus.error}</Alert>}
      <Box sx={{ width: '100%', minWidth: 0, maxWidth: '100%', overflowX: 'auto', mt: 3 }}>
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 3, px: 3 }}>
          <TextField
            placeholder="Search transactions..."
            value={searchQuery}
            onChange={handleSearchChange}
            size="small"
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon />
                </InputAdornment>
              ),
            }}
            sx={{ maxWidth: 400 }}
          />
        </Box>
        <DataGrid
          density="standard"
          getRowHeight={() => 'auto'}
          getEstimatedRowHeight={() => 56}
          rows={data}
          columns={columns}
          paginationModel={paginationModel}
          onPaginationModelChange={setPaginationModel}
          paginationMode="server"
          rowCount={rowCount}
          pageSizeOptions={[10, 20, 50, 100]}
          loading={loading}
          disableRowSelectionOnClick
          autoHeight
          sx={{
            '& .MuiDataGrid-cell': {
              borderRight: '1px solid',
              borderColor: 'divider',
              display: 'flex',
              alignItems: 'center',
              py: 1.25,
              minHeight: 56,
            },
            '& .MuiDataGrid-cell--textRight': { justifyContent: 'flex-end' },
            '& .capital-goods-description': { whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.5 },
            '& .MuiDataGrid-columnHeaderTitle': { whiteSpace: 'normal', lineHeight: 1.3 },
            '& .MuiDataGrid-columnHeaders': {
              backgroundColor: 'primary.main',
              color: 'white',
              fontSize: 14,
              fontWeight: 600,
            },
            '& .MuiDataGrid-columnHeader': {
              backgroundColor: 'primary.main',
              color: 'white',
              fontSize: 14,
              fontWeight: 600,
            },
            '& .MuiDataGrid-row:hover': {
              backgroundColor: 'action.hover',
            },
          }}
          slots={{
            noRowsOverlay: () => (
              <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', p: 4 }}>
                <Typography variant="body1" color="text.secondary">
                  No capital goods transactions found for the selected date range
                </Typography>
              </Box>
            ),
            loadingOverlay: () => (
              <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%' }}>
                <CircularProgress />
              </Box>
            ),
          }}
        />
      </Box>

      <ReceiptDialog open={incomingOpen} onClose={() => setIncomingOpen(false)} onSuccess={handleDialogSuccess} />
      <IncomingImportDialog open={incomingImportOpen} onClose={() => setIncomingImportOpen(false)} onSuccess={handleDialogSuccess} />
      <AddOutCapitalGoodsDialog
        open={addOutDialogOpen}
        onClose={() => setAddOutDialogOpen(false)}
        onSuccess={handleDialogSuccess}
      />

      <ImportCeisaExcelDialog
        open={importDialogOpen}
        onClose={() => setImportDialogOpen(false)}
        onSuccess={handleDialogSuccess}
        transactionType="CAPITAL_GOODS"
        defaultDirection="OUT"
        allowDirectionChange={false}
      />

      <EditCapitalGoodsTransactionDialog
        open={editDialogOpen}
        transaction={selectedTransaction}
        managed={selectedOutgoing}
        onClose={() => {
          setEditDialogOpen(false);
          setSelectedTransaction(null);
        }}
        onSuccess={handleDialogSuccess}
      />

      {deleteRow && <DeleteCapitalGoodsDialog key={deleteRow.id} row={deleteRow} onClose={() => setDeleteRow(null)} onDeleted={handleDeleted} />}
    </ReportLayout>
  );
}
