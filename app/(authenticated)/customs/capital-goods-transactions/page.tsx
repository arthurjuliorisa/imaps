'use client';

import { OutgoingStatus, outgoingTuple, outgoingKey, useOutgoingStatuses } from '@/app/components/customs/capital-goods-outgoing/OutgoingStatus';
import { ReceiptDialog } from '@/app/components/customs/capital-goods-incoming/ReceiptDialog';
import { ImportDialog as IncomingImportDialog } from '@/app/components/customs/capital-goods-incoming/ImportDialog';
import { ReceiptStatus, receiptKey, receiptTuple, useReceiptStatuses } from '@/app/components/customs/capital-goods-incoming/ReceiptStatus';

import { reportingUomPdfColumns } from '@/lib/customs/reporting-uom-columns';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSession } from 'next-auth/react';
import { Box, Stack, Button, CircularProgress, Typography, TextField, InputAdornment, IconButton, Tooltip, Dialog, DialogTitle, DialogContent, DialogContentText, DialogActions, Alert } from '@mui/material';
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
import { useToast } from '@/app/components/ToastProvider';
import { exportToExcel, exportToPDF, formatDate } from '@/lib/exportUtils';
import { formatQty, formatAmount } from '@/lib/utils/format';
import type { CapitalGoodsTransaction } from '@/types/transaction';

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
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [selectedTransaction, setSelectedTransaction] = useState<CapitalGoodsTransaction | null>(null);
  const [deleting, setDeleting] = useState(false);
  const listScope = JSON.stringify([company, startDate, endDate, paginationModel.page, paginationModel.pageSize, searchQuery]);
  const activeListScope = useRef(listScope);
  activeListScope.current = listScope;

  const outgoingFor = (row: CapitalGoodsTransaction | null) => {
    const t = row && outgoingTuple(row);
    return t ? outgoingStatus.receipts.get(`${t.id}/${t.outgoing_date}/${t.reference}`) : undefined;
  };
  const selectedOutgoing = outgoingFor(selectedTransaction);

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
      minWidth: 130,
    },
    {
      field: 'transactionType',
      headerName: 'Type',
      width: 70,
    },
    {
      field: 'docType',
      headerName: 'Doc Type',
      width: 90,
    },
    {
      field: 'ppkekNumber',
      headerName: 'Nomor Pendaftaran',
      flex: 1,
      minWidth: 120,
    },
    {
      field: 'regDate',
      headerName: 'Reg Date',
      width: 100,
      valueFormatter: (value) => value ? formatDate(value) : '',
    },
    {
      field: 'docNumber',
      headerName: 'Doc Number',
      flex: 1,
      minWidth: 110,
    },
    {
      field: 'docDate',
      headerName: 'Doc Date',
      width: 100,
      valueFormatter: (value) => value ? formatDate(value) : '',
    },
    {
      field: 'transactionDate',
      headerName: 'Transaction Date',
      width: 120,
      valueFormatter: (value) => value ? formatDate(value) : '',
    },
    {
      field: 'recipientName',
      headerName: 'Recipient Name',
      flex: 1,
      minWidth: 120,
    },
    {
      field: 'itemType',
      headerName: 'Item Type',
      width: 100,
    },
    {
      field: 'itemCode',
      headerName: 'Item Code',
      width: 100,
    },
    {
      field: 'itemName',
      headerName: 'Item Name',
      flex: 1,
      minWidth: 150,
    },
    {
      field: 'unit',
      headerName: 'Unit',
      width: 70,
    },
    {
      field: 'inQty',
      align: 'right',
      headerAlign: 'right',
      headerName: 'In',
      width: 80,
      type: 'number',
      valueFormatter: (value: number) => value ? formatQty(value) : '0',
    },
    {
      field: 'outQty',
      align: 'right',
      headerAlign: 'right',
      headerName: 'Out',
      width: 80,
      type: 'number',
      valueFormatter: (value: number) => value ? formatQty(value) : '0',
    },
    {
      field: 'currency',
      headerName: 'Currency',
      width: 90,
    },
    {
      field: 'valueAmount',
      align: 'right',
      headerAlign: 'right',
      headerName: 'Value Amount',
      width: 120,
      type: 'number',
      valueFormatter: (value: number) => value ? formatAmount(value) : '0',
    },
    {
      field: 'actions',
      headerName: 'Actions',
      width: 300,
      sortable: false,
      filterable: false,
      align: 'center',
      headerAlign: 'center',
      renderCell: (params: GridRenderCellParams) => (
        <Box sx={{ display: 'flex', gap: 1 }}>
          {(() => {
            const t = receiptTuple(params.row);
            const value = t ? incomingStatus.receipts.get(`${t.id}/${t.incoming_date}/${t.reference}`) : undefined;
            return value && String(value.company) === company ? <ReceiptStatus key={`${receiptKey(value)}/${value.version}`} value={value} stale={incomingStatus.stale.has(receiptKey(value))} invalidate={incomingStatus.invalidate} refresh={incomingStatus.refresh} onSuccess={() => { void fetchData(); }} /> : null;
          })()}
          {(() => {
            const value = outgoingFor(params.row);
            return value ? <OutgoingStatus key={outgoingKey(value)} value={value} stale={outgoingStatus.stale.has(outgoingKey(value))}
              invalidate={outgoingStatus.invalidate} refresh={outgoingStatus.refresh} onEdit={() => handleEdit(params.row)} onDelete={() => handleDeleteClick(params.row)} /> : null;
          })()}
          {isAdmin && params.row.transactionType === 'OUT' && outgoingStatus.loaded && !outgoingFor(params.row) && (
            <>
              <Tooltip title="Edit">
                <IconButton
                  size="small"
                  color="primary"
                  onClick={() => handleEdit(params.row)}
                >
                  <EditIcon fontSize="small" />
                </IconButton>
              </Tooltip>
              <Tooltip title="Delete">
                <IconButton
                  size="small"
                  color="error"
                  onClick={() => handleDeleteClick(params.row)}
                >
                  <DeleteIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </>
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

  const handleEdit = (transaction: CapitalGoodsTransaction) => {
    setSelectedTransaction(transaction);
    setEditDialogOpen(true);
  };

  const handleDeleteClick = (transaction: CapitalGoodsTransaction) => {
    setSelectedTransaction(transaction);
    setDeleteDialogOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!selectedTransaction || deleting) return;
    if (selectedOutgoing && (!selectedOutgoing.actions.delete || !outgoingStatus.invalidate(selectedOutgoing))) return;

    setDeleting(true);
    try {
      const response = await fetch(`/api/customs/capital-goods-transactions/${selectedTransaction.id}`, {
        method: 'DELETE',
        ...(selectedOutgoing ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outgoing_date: selectedOutgoing.date, reference: selectedOutgoing.reference, version: selectedOutgoing.version }) } : {}),
      });

      if (!response.ok) {
        throw new Error('Failed to delete transaction');
      }

      toast.success('Transaction deleted successfully');
      setDeleteDialogOpen(false);
      setSelectedTransaction(null);
      fetchData();
    } catch (error) {
      console.error('Error deleting transaction:', error);
      toast.error('Failed to delete transaction');
      if (selectedOutgoing) await outgoingStatus.refresh(selectedOutgoing).catch(() => undefined);
    } finally {
      setDeleting(false);
    }
  };

  const handleDeleteCancel = () => {
    setDeleteDialogOpen(false);
    setSelectedTransaction(null);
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
      <Box sx={{ width: '100%', mt: 3 }}>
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
            },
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

      <Dialog
        open={deleteDialogOpen}
        onClose={handleDeleteCancel}
      >
        <DialogTitle>Confirm Delete</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Are you sure you want to delete this capital goods transaction?
            {selectedTransaction && (
              <>
                <br /><br />
                <strong>Doc Number:</strong> {selectedTransaction.docNumber}<br />
                <strong>Item:</strong> {selectedTransaction.itemName}<br />
                <strong>Type:</strong> {selectedTransaction.transactionType}
              </>
            )}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleDeleteCancel} disabled={deleting}>
            Cancel
          </Button>
          <Button onClick={handleDeleteConfirm} color="error" variant="contained" disabled={deleting}>
            {deleting ? 'Deleting...' : 'Delete'}
          </Button>
        </DialogActions>
      </Dialog>
    </ReportLayout>
  );
}
