import { MissingInswUomMappingError } from '../insw-uom-mapping-error';
import { format } from 'date-fns';
import { normalizeINSWRetrievalParams } from '@/lib/utils/insw-retrieval-params';
import type { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/utils/logger';
import {
  INSWApiHeaders,
  INSWTransaksiPayload,
  INSWSaldoAwalPayload,
  INSWBarangTransaksi,
  INSWDokumenKegiatan,
  INSWBarangSaldo,
  INSWActivityCode,
  INSW_ENDPOINTS,
  ITEM_TYPE_TO_INSW_CATEGORY,
  INSWApiResponse,
  INSWTransaksiResponse,
  INSWGetDataParams,
} from '@/lib/types/insw-api.types';
import {
  INSWIntegrationRepository,
  LaporanPemasukanView,
  LaporanPengeluaranView,
  BeginningBalanceData,
  ScrapTransactionData,
  MaterialUsageData,
  ProductionOutputData,
} from '@/lib/repositories/insw-integration.repository';

export const REVISION_INSW_REASON =
  'Transaksi Perlu dilakukan pembatalan dan diproses ulang karena terdapat kesalahan input';

type AdjustmentReasonSource = {
  reason: string | null;
};

export function resolveAdjustmentKeteranganForINSW(
  wmsDocType: string | null | undefined,
  items: AdjustmentReasonSource[]
): string {
  if (wmsDocType === 'revise_adjustment') {
    return REVISION_INSW_REASON;
  }

  const uniqueReasons = Array.from(
    new Set(items.map((item) => item.reason).filter((reason) => reason))
  );

  return uniqueReasons.length > 0 ? uniqueReasons.join('; ') : '';
}

export class INSWIntegrationService {
  private repository: INSWIntegrationRepository;
  private apiHeaders: INSWApiHeaders;
  private useTestMode: boolean;
  private proxyAgentPromise: Promise<unknown> | null;
  private proxyAgentUrl: string | null;
  private undiciFetchPromise: Promise<typeof fetch> | null;
  private log = logger.child({ service: 'INSWIntegrationService' });

  constructor(
    apiKey: string,
    uniqueKey: string,
    useTestMode: boolean = true,
    private readonly incomingDatabase: PrismaClient | Prisma.TransactionClient = prisma
  ) {
    this.repository = new INSWIntegrationRepository(incomingDatabase);
    this.apiHeaders = {
      'x-insw-key': apiKey,
      'x-unique-key': uniqueKey,
    };
    this.useTestMode = useTestMode;
    this.proxyAgentPromise = null;
    this.proxyAgentUrl = null;
    this.undiciFetchPromise = null;
  }

  private hasProxyEnv(): boolean {
    return Boolean(
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy
    );
  }

  private getProxyUrlForEndpoint(endpoint: string): string | undefined {
    const protocol = new URL(endpoint).protocol;
    if (protocol === 'https:') {
      return (
        process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy
      );
    }

    return (
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy
    );
  }

  private getSafeProxyInfo(endpoint: string): {
    targetHost: string;
    proxyConfigured: boolean;
    proxyBypassedByNoProxy: boolean;
    proxyHost?: string;
    proxyPort?: string;
  } {
    const targetHost = new URL(endpoint).hostname;
    const proxyUrl = this.getProxyUrlForEndpoint(endpoint);
    const proxyBypassedByNoProxy = this.shouldBypassProxy(endpoint);

    if (!proxyUrl) {
      return { targetHost, proxyConfigured: false, proxyBypassedByNoProxy };
    }

    try {
      const parsedProxyUrl = new URL(proxyUrl);
      return {
        targetHost,
        proxyConfigured: true,
        proxyBypassedByNoProxy,
        proxyHost: parsedProxyUrl.hostname,
        proxyPort: parsedProxyUrl.port,
      };
    } catch {
      return { targetHost, proxyConfigured: true, proxyBypassedByNoProxy };
    }
  }

  private getNoProxyEnv(): string {
    return process.env.NO_PROXY || process.env.no_proxy || '';
  }

  private shouldBypassProxy(endpoint: string): boolean {
    const noProxy = this.getNoProxyEnv().trim();
    if (!noProxy) return false;
    if (noProxy === '*') return true;

    const url = new URL(endpoint);
    const hostname = url.hostname.toLowerCase();
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));

    return noProxy
      .split(/[,\s]+/)
      .filter(Boolean)
      .some((entry) => this.noProxyEntryMatches(entry, hostname, port));
  }

  private noProxyEntryMatches(entry: string, hostname: string, port: number): boolean {
    const normalizedEntry = entry.trim().toLowerCase();
    const portMatch = normalizedEntry.match(/^(.+):(\d+)$/);
    const entryHost = (portMatch ? portMatch[1] : normalizedEntry).replace(/^\*+/, '');
    const entryPort = portMatch ? Number(portMatch[2]) : 0;

    if (entryPort && entryPort !== port) return false;
    if (entryHost === '*') return true;
    if (entryHost.startsWith('.')) {
      return hostname === entryHost.slice(1) || hostname.endsWith(entryHost);
    }

    return hostname === entryHost || hostname.endsWith(`.${entryHost}`);
  }

  private async getProxyAgent(proxyUrl: string): Promise<unknown> {
    if (!this.proxyAgentPromise || this.proxyAgentUrl !== proxyUrl) {
      this.proxyAgentUrl = proxyUrl;
      this.proxyAgentPromise = import('undici').then(({ ProxyAgent }) => (
        new ProxyAgent(proxyUrl)
      ));
    }

    return this.proxyAgentPromise;
  }

  private async fetchINSW(
    endpoint: string,
    init: RequestInit,
    onInvoked?: () => void,
    beforeInvocation?: (endpoint: string) => void
  ): Promise<Response> {
    const fetchInit: RequestInit & { dispatcher?: unknown } = { ...init };
    let fetchImpl = fetch;
    const proxyUrl = this.shouldBypassProxy(endpoint)
      ? undefined
      : this.getProxyUrlForEndpoint(endpoint);

    if (proxyUrl) {
      const undiciModulePromise = import('undici');
      this.undiciFetchPromise ??= undiciModulePromise.then(({ fetch: undiciFetch }) => (
        undiciFetch as unknown as typeof fetch
      ));
      fetchInit.dispatcher = await this.getProxyAgent(proxyUrl);
      fetchImpl = await this.undiciFetchPromise;
    }

    try {
      beforeInvocation?.(endpoint);
      const invocation = fetchImpl(endpoint, fetchInit);
      onInvoked?.();
      const response = await invocation;
      if (!response.ok) {
        this.log.warn('INSW fetch returned non-success status', {
          httpStatus: response.status,
          httpStatusText: response.statusText,
          ...this.getSafeProxyInfo(endpoint),
        });
      }

      return response;
    } catch (error) {
      const err = error as Error & {
        cause?: {
          code?: string;
          message?: string;
        };
      };

      this.log.error('INSW fetch failed', {
        errorName: err.name,
        errorMessage: err.message,
        causeCode: err.cause?.code,
        causeMessage: err.cause?.message,
        ...this.getSafeProxyInfo(endpoint),
      });

      throw error;
    }
  }

  private async readINSWResponse(response: Response): Promise<INSWApiResponse> {
    const contentType = response.headers.get('content-type') || '';
    const rawResponse = await response.text();

    if (contentType.toLowerCase().includes('json')) {
      try {
        const parsed = JSON.parse(rawResponse || 'null');

        if (response.ok) {
          return parsed;
        }

        return {
          ...(parsed && typeof parsed === 'object' ? parsed : { data: parsed }),
          status: parsed?.status === true,
          message: parsed?.message || response.statusText || 'INSW request failed',
          httpStatus: response.status,
          httpStatusText: response.statusText,
          contentType,
        } as INSWApiResponse;
      } catch {
        // Fall through to raw response handling below.
      }
    }

    if (response.ok) {
      return JSON.parse(rawResponse || 'null');
    }

    return {
      code: String(response.status),
      status: false,
      message: response.statusText || 'INSW request failed',
      data: null,
      httpStatus: response.status,
      httpStatusText: response.statusText,
      contentType,
      rawResponse,
    } as INSWApiResponse;
  }

  private buildINSWErrorResponse(error: unknown): INSWApiResponse {
    const err = error as Error & {
      cause?: {
        code?: string;
        message?: string;
      };
    };

    return {
      code: err.cause?.code || 'NETWORK_ERROR',
      status: false,
      message: err.message || 'INSW request failed',
      data: null,
      errorType: 'NETWORK_ERROR',
      name: err.name,
      causeCode: err.cause?.code,
      causeMessage: err.cause?.message,
    } as INSWApiResponse;
  }

  private async postINSW(
    endpoint: string,
    init: RequestInit
  ): Promise<INSWApiResponse> {
    try {
      const response = await this.fetchINSW(endpoint, init);
      return await this.readINSWResponse(response);
    } catch (error) {
      return this.buildINSWErrorResponse(error);
    }
  }

  private formatINSWDate(date: Date): string {
    return format(date, 'dd-MM-yyyy HH:mm:ss.SSS');
  }

  private formatINSWDateOnly(date: Date): string {
    return format(date, 'dd-MM-yyyy');
  }

  private mapItemTypeToINSWCategory(itemType: string): string {
    return ITEM_TYPE_TO_INSW_CATEGORY[itemType] || '1';
  }

  private async loadUomMappings(): Promise<Map<string, string>> {
    const mappings = await this.incomingDatabase.insw_uom_mapping.findMany({ where: { is_active: true } });
    return new Map(mappings.map((m) => [m.wms_uom.toUpperCase(), m.insw_uom]));
  }

  private mapCustomsDocTypeToINSWDocCode(
    customsDocType: string | null
  ): string | null {
    if (!customsDocType) {
      return null;
    }

    const mapping: Record<string, string> = {
      BC23: '0407023',
      BC27: '0407027',
      BC27IN: '0407027',
      BC27OUT: '0407027',
      BC40: '0407040',
      BC30: '0407030',
      BC25: '0407025',
      BC41: '0407041',
      BC261: '0407261',
      BC262: '0407262',
      PPKEKTLDDP: '0407613',
      PPKEKLDIN: '0407611',
      PPKEKLDPOUT: '0407631',
      free_movement: '0407008',
      'free_movement-IN': '0407008',
      'free_movement-OUT': '0407008'
    };

    return mapping[customsDocType] || null;
  }

  private buildTransactionDocuments(
    item: {
      is_non_facility?: boolean;
      customs_document_type: string | null;
      cust_doc_registration_no: string | null;
      reg_date: Date | null;
      doc_number: string;
      doc_date: Date;
    },
    fallbackDocumentCode: string
  ) {
    if (item.is_non_facility) {
      return [];
    }

    return [
      {
        kodeDokumen:
          this.mapCustomsDocTypeToINSWDocCode(
            item.customs_document_type
          ) || fallbackDocumentCode,
        nomorDokumen: item.cust_doc_registration_no || item.doc_number,
        tanggalDokumen: this.formatINSWDateOnly(
          item.reg_date || item.doc_date
        ),
      },
    ];
  }

  async convertPemasukanToINSW(
    companyCode: number,
    ids: number[],
    incomingDate?: string
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getLaporanPemasukanByIds(
      companyCode,
      ids,
      incomingDate
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PEMASUKAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupPemasukanByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.items[0].wms_id || group.doc_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.doc_date),
        namaEntitas: group.shipper_name || 'Unknown',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.type_code),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.quantity),
          kdSatuan: (() => {
            const key = (item.unit || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.value_amount || 0),
          dokumen: this.buildTransactionDocuments(item, '0407020'),
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PEMASUKAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertPengeluaranToINSWByIds(
    companyCode: number,
    ids: number[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getLaporanPengeluaranByIds(
      companyCode,
      ids
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PENGELUARAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupPengeluaranByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.items[0].wms_id || group.doc_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.doc_date),
        namaEntitas: group.recipient_name || 'Unknown',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.type_code),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.quantity),
          kdSatuan: (() => {
            const key = (item.unit || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.value_amount || 0),
          dokumen: this.buildTransactionDocuments(item, '0407631'),
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PENGELUARAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertPengeluaranToINSWByWmsIds(
    companyCode: number,
    wmsIds: string[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getLaporanPengeluaranByWmsIds(
      companyCode,
      wmsIds
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PENGELUARAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupPengeluaranByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.items[0].wms_id || group.doc_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.doc_date),
        namaEntitas: group.recipient_name || 'Unknown',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.type_code),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.quantity),
          kdSatuan: (() => {
            const key = (item.unit || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.value_amount || 0),
          dokumen: this.buildTransactionDocuments(item, '0407631'),
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new Error(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PENGELUARAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertScrapInToINSW(
    companyCode: number,
    transactionIds: number[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getScrapTransactionByIds(
      companyCode,
      transactionIds
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PEMASUKAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupScrapTransactionsByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.document_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.transaction_date),
        namaEntitas: group.source || 'Scrap Collection',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.qty),
          kdSatuan: (() => {
            const key = (item.uom || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.amount || 0),
          dokumen: [],
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new Error(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PEMASUKAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertScrapOutToINSW(
    companyCode: number,
    transactionIds: number[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getScrapTransactionByIds(
      companyCode,
      transactionIds
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PENGELUARAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupScrapTransactionsByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.document_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.transaction_date),
        namaEntitas: group.recipient_name || 'Unknown',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.qty),
          kdSatuan: (() => {
            const key = (item.uom || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.amount || 0),
          dokumen: [
            {
              kodeDokumen:
                this.mapCustomsDocTypeToINSWDocCode(
                  item.customs_document_type || ''
                ) || '0407631',
              nomorDokumen: item.ppkek_number || group.document_number,
              tanggalDokumen: this.formatINSWDateOnly(
                item.customs_registration_date || group.transaction_date
              ),
            },
          ],
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new Error(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PENGELUARAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertCapitalGoodsOutToINSWByWmsIds(
    companyCode: number,
    wmsIds: string[],
    source?: { id: number; date: string }
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getLaporanPengeluaranByWmsIds(
      companyCode,
      wmsIds,
      source
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PENGELUARAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const groupedByDoc = this.groupPengeluaranByDocument(data);

    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map(
      (group) => ({
        nomorDokKegiatan: group.items[0].wms_id || group.doc_number,
        tanggalKegiatan: this.formatINSWDateOnly(group.doc_date),
        namaEntitas: group.recipient_name || 'Unknown',
        barangTransaksi: group.items.map((item) => ({
          kdKategoriBarang: this.mapItemTypeToINSWCategory(item.type_code),
          kdBarang: item.item_code,
          uraianBarang: item.item_name,
          jumlah: Number(item.quantity),
          kdSatuan: (() => {
            const key = (item.unit || '').toUpperCase();
            const mapped = uomMap.get(key) ?? null;
            if (!mapped) missingUoms.add(key);
            return mapped || key;
          })(),
          nilai: Number(item.value_amount || 0),
          dokumen: this.buildTransactionDocuments(item, '0407631'),
        })),
      })
    );

    if (missingUoms.size > 0) {
      throw new Error(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.PENGELUARAN,
          dokumenKegiatan,
        },
      ],
    };
  }

  async convertSaldoAwalToINSW(
    companyCode: number,
    balanceDate?: Date
  ): Promise<INSWSaldoAwalPayload> {
    const data = await this.repository.getBeginningBalances(
      companyCode,
      balanceDate
    );

    const uomMap = await this.loadUomMappings();

    const effectiveDate = balanceDate || new Date();
    const barangSaldo: INSWBarangSaldo[] = data.map((item) => ({
      kd_kategori_barang: this.mapItemTypeToINSWCategory(item.item_type),
      kd_barang: item.item_code,
      uraian_barang: item.item_name,
      jumlah: Number(item.qty),
      satuan: uomMap.get(item.uom.toUpperCase()) || item.uom,
      nilai: 0,
      tanggal_declare: this.formatINSWDateOnly(item.balance_date),
    }));

    const docNumber = `${companyCode}/SAL/${format(effectiveDate, 'yyyy')}`;

    return {
      data: {
        no_kegiatan: docNumber,
        tgl_kegiatan: this.formatINSWDateOnly(effectiveDate),
        barangSaldo,
      },
    };
  }

  async convertMaterialUsageToINSW(
    companyCode: number,
    ids: number[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getMaterialUsageByIds(
      companyCode,
      ids
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PENGELUARAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    // Get wms_id mapping from material_usages
    const wmsIdMap = new Map<number, string>();
    const uniqueTransactionIds = [...new Set(data.map((item) => item.transaction_id))];
    const materialUsages = await this.incomingDatabase.material_usages.findMany({
      where: {
        id: { in: uniqueTransactionIds },
        company_code: companyCode,
      },
      select: { id: true, wms_id: true },
    });
    materialUsages.forEach((mu) => wmsIdMap.set(Number(mu.id), mu.wms_id));

    const groupedByDoc = this.groupMaterialUsageByDocument(data);

    const kdKegiatan = groupedByDoc[0].items[0].reversal === 'Y'
      ? INSWActivityCode.PEMASUKAN : INSWActivityCode.PENGELUARAN;
    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map((group) => ({
      nomorDokKegiatan: wmsIdMap.get(group.items[0].transaction_id) || group.internal_evidence_number,
      tanggalKegiatan: this.formatINSWDateOnly(group.transaction_date),
      namaEntitas: group.company_name,
      barangTransaksi: group.items.map((item) => ({
        kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
        kdBarang: item.item_code,
        uraianBarang: item.item_name,
        jumlah: Number(item.qty),
        kdSatuan: (() => {
          const key = (item.uom || '').toUpperCase();
          const mapped = uomMap.get(key) ?? null;
          if (!mapped) missingUoms.add(key);
          return mapped || key;
        })(),
        nilai: Number(item.amount || 0),
        dokumen: [],
      })),
    }));

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        { kdKegiatan, dokumenKegiatan },
      ],
    };
  }

  async convertProductionOutputToINSW(
    companyCode: number,
    ids: number[]
  ): Promise<INSWTransaksiPayload> {
    const data = await this.repository.getProductionOutputByIds(
      companyCode,
      ids
    );

    if (data.length === 0) {
      return {
        data: [
          {
            kdKegiatan: INSWActivityCode.PEMASUKAN,
            dokumenKegiatan: [],
          },
        ],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    // Get wms_id mapping from production_outputs
    const wmsIdMap = new Map<number, string>();
    const uniqueTransactionIds = [...new Set(data.map((item) => item.transaction_id))];
    const productionOutputs = await this.incomingDatabase.production_outputs.findMany({
      where: {
        id: { in: uniqueTransactionIds },
        company_code: companyCode,
      },
      select: { id: true, wms_id: true },
    });
    productionOutputs.forEach((po) => wmsIdMap.set(Number(po.id), po.wms_id));

    const groupedByDoc = this.groupProductionOutputByDocument(data);

    const kdKegiatan = groupedByDoc[0].items[0].reversal === 'Y'
      ? INSWActivityCode.PENGELUARAN : INSWActivityCode.PEMASUKAN;
    const dokumenKegiatan: INSWDokumenKegiatan[] = groupedByDoc.map((group) => ({
      nomorDokKegiatan: wmsIdMap.get(group.items[0].transaction_id) || group.internal_evidence_number,
      tanggalKegiatan: this.formatINSWDateOnly(group.transaction_date),
      namaEntitas: group.company_name,
      barangTransaksi: group.items.map((item) => ({
        kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
        kdBarang: item.item_code,
        uraianBarang: item.item_name,
        jumlah: Number(item.qty),
        kdSatuan: (() => {
          const key = (item.uom || '').toUpperCase();
          const mapped = uomMap.get(key) ?? null;
          if (!mapped) missingUoms.add(key);
          return mapped || key;
        })(),
        nilai: Number(item.amount || 0),
        dokumen: [],
      })),
    }));

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        { kdKegiatan, dokumenKegiatan },
      ],
    };
  }

  async convertStockOpnameToINSW(
    companyCode: number,
    stockOpnameId: number
  ): Promise<INSWTransaksiPayload> {
    const opname = await this.incomingDatabase.wms_stock_opnames.findFirst({
      where: { id: BigInt(stockOpnameId), company_code: companyCode },
      include: { items: true },
    });

    if (!opname || opname.items.length === 0) {
      return {
        data: [{ kdKegiatan: INSWActivityCode.STOCK_OPNAME, dokumenKegiatan: [] }],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    // ✅ v3.4.0 Phase 1.3: Handle NULL actual_qty_count with fallback values
    // Fallback order: actual_qty_count → wms_ending → system_qty → 0
    // This ensures we never send jumlah:0 when data is available
    const barangTransaksi: INSWBarangTransaksi[] = opname.items.map((item) => {
      const uomKey = (item.uom || '').toUpperCase();
      const kdSatuan = uomMap.get(uomKey) ?? null;
      if (!kdSatuan) missingUoms.add(uomKey);
      
      // ✅ Calculate jumlah with fallback logic
      const jumlahValue = item.actual_qty_count ?? 
                         (item.wms_ending as any) ?? 
                         (item.system_qty as any) ?? 
                         0;
      
      return {
        kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
        kdBarang: item.item_code,
        uraianBarang: item.item_name,
        jumlah: Number(jumlahValue),
        kdSatuan: kdSatuan || uomKey,
        nilai: Number(item.amount || 0),
        dokumen: [],
      };
    });

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    return {
      data: [
        {
          kdKegiatan: INSWActivityCode.STOCK_OPNAME,
          dokumenKegiatan: [
            {
              nomorDokKegiatan: opname.wms_id,
              tanggalKegiatan: this.formatINSWDateOnly(opname.document_date),
              namaEntitas: String(opname.company_code),
              barangTransaksi,
            },
          ],
        },
      ],
    };
  }

  async convertAdjustmentToINSW(
    companyCode: number,
    adjustmentId: number
  ): Promise<INSWTransaksiPayload> {
    const adjustment = await this.incomingDatabase.adjustments.findFirst({
      where: { id: adjustmentId, company_code: companyCode, deleted_at: null },
      include: {
        items: {
          where: { deleted_at: null },
        },
      },
    });

    if (!adjustment || adjustment.items.length === 0) {
      return {
        data: [{ kdKegiatan: INSWActivityCode.ADJUSTMENT, dokumenKegiatan: [] }],
      };
    }

    const uomMap = await this.loadUomMappings();
    const missingUoms = new Set<string>();

    const barangTransaksi: INSWBarangTransaksi[] = adjustment.items.map((item) => {
      const uomKey = (item.uom || '').toUpperCase();
      const kdSatuan = uomMap.get(uomKey) ?? null;
      if (!kdSatuan) missingUoms.add(uomKey);
      const signedQty = item.adjustment_type === 'LOSS' ? -Number(item.qty) : Number(item.qty);
      return {
        kdKategoriBarang: this.mapItemTypeToINSWCategory(item.item_type),
        kdBarang: item.item_code,
        uraianBarang: item.item_name,
        jumlah: signedQty,
        kdSatuan: kdSatuan || uomKey,
        nilai: 0,
        dokumen: [],
      };
    });

    if (missingUoms.size > 0) {
      throw new MissingInswUomMappingError(
        `UOM mapping tidak ditemukan untuk: ${Array.from(missingUoms).join(', ')}. ` +
        `Silakan tambahkan mapping di menu INSW > UOM Mapping terlebih dahulu.`
      );
    }

    const keteranganDokumen = resolveAdjustmentKeteranganForINSW(
      adjustment.wms_doc_type,
      adjustment.items
    );

    const payload = {
      data: [
        {
          kdKegiatan: INSWActivityCode.ADJUSTMENT,
          dokumenKegiatan: [
            {
              nomorDokKegiatan: adjustment.wms_id,
              tanggalKegiatan: this.formatINSWDateOnly(adjustment.transaction_date),
              namaEntitas: String(adjustment.company_code),
              keterangan: keteranganDokumen,
              barangTransaksi,
            },
          ],
        },
      ],
    };

    return payload;
  }

  private groupMaterialUsageByDocument(data: MaterialUsageData[]) {
    const grouped = new Map<number, MaterialUsageData[]>();

    data.forEach((item) => {
      // Group by transaction_id to ensure 1 WMS header = 1 INSW dokumenKegiatan
      const key = item.transaction_id;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(item);
    });

    return Array.from(grouped.values()).map((items) => ({
      internal_evidence_number: items[0].internal_evidence_number,
      transaction_date: items[0].transaction_date,
      company_name: items[0].company_name,
      transaction_id: items[0].transaction_id,
      items,
    }));
  }

  private groupProductionOutputByDocument(data: ProductionOutputData[]) {
    const grouped = new Map<number, ProductionOutputData[]>();

    data.forEach((item) => {
      // Group by transaction_id to ensure 1 WMS header = 1 INSW dokumenKegiatan
      const key = item.transaction_id;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(item);
    });

    return Array.from(grouped.values()).map((items) => ({
      internal_evidence_number: items[0].internal_evidence_number,
      transaction_date: items[0].transaction_date,
      company_name: items[0].company_name,
      transaction_id: items[0].transaction_id,
      items,
    }));
  }

  private groupScrapTransactionsByDocument(data: ScrapTransactionData[]) {
    const grouped = new Map<string, ScrapTransactionData[]>();

    data.forEach((item) => {
      const key = `${item.document_number}_${format(item.transaction_date, 'yyyy-MM-dd')}`;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(item);
    });

    return Array.from(grouped.values()).map((items) => ({
      document_number: items[0].document_number,
      transaction_date: items[0].transaction_date,
      source: items[0].source,
      recipient_name: items[0].recipient_name,
      items,
    }));
  }

  private groupPemasukanByDocument(data: LaporanPemasukanView[]) {
    const grouped = new Map<string, LaporanPemasukanView[]>();

    data.forEach((item) => {
      const key = `${item.doc_number}_${format(item.doc_date, 'yyyy-MM-dd')}`;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(item);
    });

    return Array.from(grouped.values()).map((items) => ({
      doc_number: items[0].doc_number,
      doc_date: items[0].doc_date,
      shipper_name: items[0].shipper_name,
      items,
    }));
  }

  private groupPengeluaranByDocument(data: LaporanPengeluaranView[]) {
    const grouped = new Map<string, LaporanPengeluaranView[]>();

    data.forEach((item) => {
      const key = `${item.doc_number}_${format(item.doc_date, 'yyyy-MM-dd')}`;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(item);
    });

    return Array.from(grouped.values()).map((items) => ({
      doc_number: items[0].doc_number,
      doc_date: items[0].doc_date,
      recipient_name: items[0].recipient_name,
      items,
    }));
  }

  async postSaldoAwal(
    payload: INSWSaldoAwalPayload
  ): Promise<INSWApiResponse> {
    const endpoint = this.useTestMode
      ? INSW_ENDPOINTS.saldoAwal.temp
      : INSW_ENDPOINTS.saldoAwal.real;

    return this.postINSW(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.apiHeaders,
      },
      body: JSON.stringify(payload),
    });
  }

  async postPemasukan(
    payload: INSWTransaksiPayload
  ): Promise<INSWApiResponse> {
    return this.postTransaction(payload);
  }

  async postPengeluaran(
    payload: INSWTransaksiPayload
  ): Promise<INSWApiResponse> {
    return this.postTransaction(payload);
  }

  async postStockOpname(
    payload: INSWTransaksiPayload
  ): Promise<INSWApiResponse> {
    return this.postTransaction(payload);
  }

  async postAdjustment(
    payload: INSWTransaksiPayload
  ): Promise<INSWApiResponse> {
    return this.postTransaction(payload);
  }

  private transactionRequest(body: string, signal?: AbortSignal): {
    endpoint: string; init: RequestInit;
  } {
    const endpoint = this.useTestMode
      ? INSW_ENDPOINTS.transaksi.temp
      : INSW_ENDPOINTS.transaksi.real;
    return { endpoint, init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.apiHeaders,
      },
      body,
      ...(signal ? { signal } : {}),
    } };
  }

  private postTransaction(payload: INSWTransaksiPayload): Promise<INSWApiResponse> {
    const { endpoint, init } = this.transactionRequest(JSON.stringify(payload));
    // Legacy response/error handling remains unchanged.
    return this.postINSW(endpoint, init);
  }

  /**
   * Raw transaction-only transport seam for a future reviewed worker adapter.
   * Caller must verify the frozen hash and persist admission BEFORE invocation,
   * then track invocation/body settlement. This method provides no ownership,
   * source validation, toggle authorization, enqueue or domain finalization.
   * Keeping the raw response/error lets the worker classify HTTP and ambiguity
   * without the legacy wrapper converting network errors into business JSON.
   */
  requestFrozenTransaction(body: string, signal: AbortSignal,
    transport?: (endpoint: string, init: RequestInit) => Promise<Response>, onInvoked?: () => void,
    beforeInvocation?: (endpoint: string) => void): Promise<Response> {
    const { endpoint, init } = this.transactionRequest(body, signal);
    if (!transport) return this.fetchINSW(endpoint, { ...init, redirect: 'error' }, onInvoked, beforeInvocation);
    beforeInvocation?.(endpoint);
    const invocation = transport(endpoint, { ...init, redirect: 'error' });
    onInvoked?.();
    return invocation;
  }

  private async getTransactions(
    activity: INSWActivityCode,
    params: INSWGetDataParams
  ): Promise<INSWApiResponse<INSWTransaksiResponse[]>> {
    const dates = normalizeINSWRetrievalParams(params);
    const endpoint = new URL(this.useTestMode
      ? INSW_ENDPOINTS.transaksi.temp
      : INSW_ENDPOINTS.transaksi.real);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/${activity}/`;
    endpoint.searchParams.set('tglAwal', dates.tglAwal);
    endpoint.searchParams.set('tglAkhir', dates.tglAkhir);

    const response = await this.fetchINSW(endpoint.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...this.apiHeaders,
      },
    });

    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || Array.isArray(result) ||
        typeof (result as { status?: unknown }).status !== 'boolean') {
      throw new Error('Invalid INSW retrieval response');
    }
    const envelope = result as INSWApiResponse<INSWTransaksiResponse[]>;
    if (!response.ok) {
      // HTTP failure must never become success through a contradictory body.
      return { ...envelope, status: false };
    }
    if (envelope.status && !Array.isArray(envelope.data)) {
      throw new Error('Invalid INSW retrieval response');
    }
    // This is retrieval data only: an empty array is not proof of non-delivery.
    // No completeness, provider consistency or absence guarantee is inferred.
    return envelope;
  }

  async getPemasukan(
    params: INSWGetDataParams
  ): Promise<INSWApiResponse<INSWTransaksiResponse[]>> {
    return this.getTransactions(INSWActivityCode.PEMASUKAN, params);
  }

  async getPengeluaran(
    params: INSWGetDataParams
  ): Promise<INSWApiResponse<INSWTransaksiResponse[]>> {
    return this.getTransactions(INSWActivityCode.PENGELUARAN, params);
  }

  async getStockOpname(
    params: INSWGetDataParams
  ): Promise<INSWApiResponse<INSWTransaksiResponse[]>> {
    return this.getTransactions(INSWActivityCode.STOCK_OPNAME, params);
  }

  async getAdjustment(
    params: INSWGetDataParams
  ): Promise<INSWApiResponse<INSWTransaksiResponse[]>> {
    return this.getTransactions(INSWActivityCode.ADJUSTMENT, params);
  }

  async cleansingData(npwp: string): Promise<INSWApiResponse> {
    if (!this.useTestMode) {
      throw new Error('Cleansing data only available in test mode');
    }

    const endpoint = `${INSW_ENDPOINTS.transaksi.temp}?npwp=${npwp}`;

    return this.postINSW(endpoint, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        ...this.apiHeaders,
      },
    });
  }

  async registrasiFinal(): Promise<INSWApiResponse> {
    if (!this.useTestMode) {
      throw new Error('Final registration only available in test mode');
    }

    return this.postINSW(INSW_ENDPOINTS.registrasi.temp, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...this.apiHeaders,
      },
    });
  }
}
