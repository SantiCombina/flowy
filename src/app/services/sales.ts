'use server';

import { revalidateTag, unstable_cache } from 'next/cache';
import type { Where } from 'payload';

import { cacheTags } from '@/lib/cache-tags';
import type { CreatedSaleRecord } from '@/lib/created-sale-share';
import { calculatePrice, moneyEquals, multiplyMoney, roundMoney } from '@/lib/money';
import { notifyEvent } from '@/lib/notify';
import { resolveId } from '@/lib/payload-utils';
import { publishStockRefresh } from '@/lib/publish-stock-refresh';
import { lockSaleForUpdate } from '@/lib/sale-payment-ledger';
import { lockStockForUpdate } from '@/lib/stock-locks';
import { formatCurrency } from '@/lib/utils';
import { formatSaleVariantDisplayName } from '@/lib/variant-display-name';
import type { Sale } from '@/payload-types';
import type { SaleValues } from '@/schemas/sales/sale-schema';

async function getPayloadClient() {
  const payload = await import('@/lib/payload');
  return payload.getPayloadClient();
}

type SaleCreateData = Omit<Sale, 'id' | 'createdAt' | 'updatedAt'> &
  Partial<Pick<Sale, 'id' | 'createdAt' | 'updatedAt'>>;

export interface MonthlyDemand {
  month: string;
  units: number;
  revenue: number;
}

export interface MonthSummary {
  units: number;
  revenue: number;
}

export interface VariantSalesHistory {
  variantId: number;
  lastSoldAt: string | null;
  totalUnits: number;
  totalRevenue: number;
  monthly: MonthlyDemand[];
  currentMonth: MonthSummary;
  previousMonth: MonthSummary;
}

export interface VariantDemandSummary {
  lastSoldAt: string | null;
  totalUnits: number;
}

export interface SaleVariantOption {
  variantId: number;
  productName: string;
  brandName?: string;
  presentationLabel?: string;
  code?: string;
  price: number;
  warehouseStock: number;
  personalStock: number;
}

export interface SaleClientOption {
  id: number;
  name: string;
  phone?: string;
}

export interface SaleOptions {
  variants: SaleVariantOption[];
  clients: SaleClientOption[];
}

export interface SaleItemDetail {
  variantId: number;
  variantName: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  stockSource: 'warehouse' | 'personal';
}

export interface SaleRow {
  id: number;
  date: string;
  sellerId: number;
  sellerName: string;
  clientId?: number;
  clientName?: string;
  clientZoneId?: number;
  clientZoneName?: string;
  notes?: string;
  itemCount: number;
  total: number;
  paymentMethod: 'cash' | 'transfer' | 'check' | null;
  paymentStatus: 'pending' | 'partially_collected' | 'collected';
  amountPaid: number;
  collectedAt?: string;
  checkDueDate?: string;
  deliveryStatus: 'pending' | 'delivered';
  deliveredAt?: string;
  items: SaleItemDetail[];
}

async function _getSaleOptions(sellerId: number, ownerId: number, forceRefresh = false): Promise<SaleOptions> {
  if (forceRefresh) return _getSaleOptions(sellerId, ownerId);
  const payload = await getPayloadClient();

  const [variantsResult, inventoryResult, clientsResult] = await Promise.all([
    payload.find({
      collection: 'product-variants',
      where: { owner: { equals: ownerId } },
      depth: 2,
      limit: 1000,
      overrideAccess: true,
    }),
    payload.find({
      collection: 'mobile-seller-inventory',
      where: {
        and: [{ seller: { equals: sellerId } }, { owner: { equals: ownerId } }],
      },
      limit: 1000,
      overrideAccess: true,
    }),
    payload.find({
      collection: 'clients',
      where: { owner: { equals: ownerId } },
      sort: 'name',
      limit: 1000,
      overrideAccess: true,
    }),
  ]);

  const personalStockMap = new Map<number, number>();
  for (const inv of inventoryResult.docs) {
    const variantId = typeof inv.variant === 'number' ? inv.variant : inv.variant.id;
    personalStockMap.set(variantId, inv.quantity);
  }

  const variants: SaleVariantOption[] = variantsResult.docs.map((variant) => {
    const product = typeof variant.product === 'object' ? variant.product : null;
    const presentation = variant.presentation && typeof variant.presentation === 'object' ? variant.presentation : null;
    const brand = product?.brand && typeof product.brand === 'object' ? product.brand : null;

    return {
      variantId: variant.id,
      productName: product?.name ?? 'Producto desconocido',
      brandName: brand?.name ?? undefined,
      presentationLabel: presentation?.label ?? undefined,
      code: variant.code ?? undefined,
      price: calculatePrice(variant.costPrice, variant.profitMargin ?? 0),
      warehouseStock: variant.stock,
      personalStock: personalStockMap.get(variant.id) ?? 0,
    };
  });

  const clients: SaleClientOption[] = clientsResult.docs.map((client) => ({
    id: client.id,
    name: client.name,
    phone: client.phone ?? undefined,
  }));

  return { variants, clients };
}

export async function getSaleOptions(sellerId: number, ownerId: number, forceRefresh = false): Promise<SaleOptions> {
  if (forceRefresh) return _getSaleOptions(sellerId, ownerId);
  return unstable_cache(
    async () => _getSaleOptions(sellerId, ownerId),
    ['sale-options', String(ownerId), String(sellerId)],
    {
      revalidate: 60 * 2,
      tags: [cacheTags.saleOptions(ownerId)],
    },
  )();
}

export async function createSale(sellerId: number, ownerId: number, data: SaleValues): Promise<CreatedSaleRecord> {
  const payload = await getPayloadClient();

  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) {
    throw new Error('No se pudo iniciar la transacción de base de datos');
  }

  const lowStockNotifications: Array<{
    recipientId: number;
    ownerId: number;
    type: 'stock_low';
    title: string;
    body: string;
    metadata: Record<string, unknown>;
  }> = [];

  let sale: Sale | undefined;
  let sellerName: string;
  let total = 0;
  let variantDisplayNames: Record<number, string> = {};

  try {
    const sellerUser = await payload.findByID({
      collection: 'users',
      id: sellerId,
      depth: 0,
      overrideAccess: true,
      req: { transactionID },
    });
    if (!sellerUser || (sellerId !== ownerId && resolveId(sellerUser.owner) !== ownerId)) {
      throw new Error('Vendedor no encontrado');
    }
    sellerName = sellerUser.name;
    const variantIds = data.items.map((item) => item.variantId);
    await lockStockForUpdate(payload.db.sessions, transactionID, ownerId, variantIds, sellerId);
    const variantsResult = await payload.find({
      collection: 'product-variants',
      where: {
        and: [{ id: { in: variantIds } }, { owner: { equals: ownerId } }],
      },
      depth: 2,
      limit: variantIds.length,
      overrideAccess: true,
      req: { transactionID },
    });
    const variantMap = new Map(variantsResult.docs.map((v) => [v.id, { ...v }]));
    variantDisplayNames = Object.fromEntries(
      variantsResult.docs.map((variant) => {
        const product = typeof variant.product === 'object' ? variant.product : null;
        const brand = product?.brand && typeof product.brand === 'object' ? product.brand : null;
        const presentation =
          variant.presentation && typeof variant.presentation === 'object' ? variant.presentation : null;

        return [
          variant.id,
          formatSaleVariantDisplayName({
            brandName: brand?.name ?? undefined,
            productName: product?.name ?? 'Producto desconocido',
            presentationLabel: presentation?.label ?? undefined,
          }),
        ];
      }),
    );

    const personalItems = data.items.filter((item) => item.stockSource === 'personal');
    const inventoryMap = new Map<number, { id: number; quantity: number }>();
    if (personalItems.length > 0) {
      const personalVariantIds = personalItems.map((item) => item.variantId);
      const inventoryResult = await payload.find({
        collection: 'mobile-seller-inventory',
        where: {
          and: [
            { owner: { equals: ownerId } },
            { seller: { equals: sellerId } },
            { variant: { in: personalVariantIds } },
          ],
        },
        limit: personalVariantIds.length,
        overrideAccess: true,
        req: { transactionID },
      });
      for (const inv of inventoryResult.docs) {
        const variantId = typeof inv.variant === 'number' ? inv.variant : inv.variant.id;
        inventoryMap.set(variantId, { id: inv.id, quantity: inv.quantity });
      }
    }

    for (const item of data.items) {
      const variant = variantMap.get(item.variantId);
      if (!variant) throw new Error(`Variante ${item.variantId} no encontrada`);

      if (item.stockSource === 'warehouse') {
        if (variant.stock < item.quantity) {
          throw new Error(
            `Stock insuficiente en depósito para ${variant.code ?? item.variantId}. ` +
              `Disponible: ${variant.stock}, requerido: ${item.quantity}`,
          );
        }

        const previousStock = variant.stock;
        const newStock = previousStock - item.quantity;
        variant.stock = newStock;

        await payload.update({
          collection: 'product-variants',
          id: item.variantId,
          data: { stock: newStock },
          overrideAccess: true,
          req: { transactionID },
        });

        await payload.create({
          collection: 'stock-movements',
          data: {
            variant: item.variantId,
            type: 'sale',
            quantity: item.quantity,
            previousStock,
            newStock,
            owner: ownerId,
            createdBy: sellerId,
          },
          overrideAccess: true,
          req: { transactionID },
        });

        if (variant.minimumStock && variant.minimumStock > 0 && newStock > 0 && newStock <= variant.minimumStock) {
          const productName = typeof variant.product === 'object' ? variant.product.name : `Variante ${item.variantId}`;
          lowStockNotifications.push({
            recipientId: ownerId,
            ownerId,
            type: 'stock_low',
            title: 'Stock bajo',
            body: `Stock bajo: ${productName}, quedan ${newStock} unidades`,
            metadata: {
              variantId: item.variantId,
              newStock,
              minimumStock: variant.minimumStock,
            },
          });
        }
      } else {
        const inventoryRecord = inventoryMap.get(item.variantId);

        if (!inventoryRecord || inventoryRecord.quantity < item.quantity) {
          throw new Error(
            `Stock insuficiente en inventario personal para ${variant.code ?? item.variantId}. ` +
              `Disponible: ${inventoryRecord?.quantity ?? 0}, requerido: ${item.quantity}`,
          );
        }

        const previousQuantity = inventoryRecord.quantity;
        const newMobileStock = previousQuantity - item.quantity;
        inventoryRecord.quantity = newMobileStock;

        await payload.update({
          collection: 'mobile-seller-inventory',
          id: inventoryRecord.id,
          data: { quantity: newMobileStock },
          overrideAccess: true,
          req: { transactionID },
        });

        await payload.create({
          collection: 'stock-movements',
          data: {
            variant: item.variantId,
            type: 'sale',
            quantity: item.quantity,
            previousStock: previousQuantity,
            newStock: newMobileStock,
            mobileSeller: sellerId,
            owner: ownerId,
            createdBy: sellerId,
          },
          overrideAccess: true,
          req: { transactionID },
        });
      }
    }

    total = roundMoney(data.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
    const isImmediate = data.paymentMethod !== 'credit';
    const hasAmountToCollect = total > 0;
    const now = new Date().toISOString();

    sale = (await payload.create({
      collection: 'sales',
      draft: false,
      data: {
        seller: sellerId,
        owner: ownerId,
        ...(data.clientId ? { client: data.clientId } : {}),
        date: now,
        items: data.items.map((item) => ({
          variant: item.variantId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          stockSource: item.stockSource,
        })),
        total,
        amountPaid: isImmediate && hasAmountToCollect ? total : 0,
        paymentStatus: isImmediate && hasAmountToCollect ? ('collected' as const) : ('pending' as const),
        deliveryStatus: data.immediateDelivery ? ('delivered' as const) : ('pending' as const),
        ...(data.immediateDelivery ? { deliveredAt: now } : {}),
        ...(isImmediate && hasAmountToCollect
          ? {
              paymentMethod: data.paymentMethod as 'cash' | 'transfer' | 'check',
            }
          : {}),
        ...(isImmediate && hasAmountToCollect ? { collectedAt: now } : {}),
        ...(data.checkDueDate ? { checkDueDate: data.checkDueDate } : {}),
        ...(data.notes ? { notes: data.notes } : {}),
      } as unknown as SaleCreateData,
      overrideAccess: true,
      req: { transactionID },
    })) as unknown as Sale;

    if (isImmediate && hasAmountToCollect) {
      await payload.create({
        collection: 'sale-payments',
        data: {
          sale: sale.id,
          seller: sellerId,
          owner: ownerId,
          amount: total,
          date: now,
          paymentMethod: data.paymentMethod as 'cash' | 'transfer' | 'check',
          ...(data.checkDueDate ? { checkDueDate: data.checkDueDate } : {}),
          registeredBy: sellerId,
          source: 'live',
        },
        overrideAccess: true,
        req: { transactionID },
      });
    }

    await payload.db.commitTransaction(transactionID);
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID);
    throw error;
  }

  await publishStockRefresh(ownerId);
  for (const notification of lowStockNotifications) {
    await notifyEvent(notification);
  }

  await notifyEvent({
    recipientId: ownerId,
    ownerId,
    sellerId,
    type: 'sale_created',
    title: 'Nueva venta',
    body: `Nueva venta de ${sellerName} por ${formatCurrency(total)}`,
    metadata: { saleId: sale.id, total, sellerId },
  });

  try {
    revalidateTag(cacheTags.sales(sellerId));
    revalidateTag(cacheTags.sales(ownerId));
    revalidateTag(cacheTags.dashboard());
    revalidateTag(cacheTags.clientsDebts(ownerId));
  } catch {}

  return { sale: sale as Sale, variantDisplayNames };
}

export interface SalesListFilters {
  dateFrom?: string;
  dateTo?: string;
  paymentStatus?: 'pending' | 'collected';
  zone?: number;
  paymentMethod?: 'cash' | 'transfer' | 'check' | '__credit__';
  deliveryStatus?: 'pending' | 'delivered';
}

export interface SalesListOptions {
  page?: number;
  limit?: number;
  sort?: string;
  sortDir?: 'asc' | 'desc';
}

function buildSortDirection(sortDir: 'asc' | 'desc' | undefined): '' | '-' {
  return sortDir === 'asc' ? '' : '-';
}

function buildSortField(sort: string | undefined, sortDirValue: 'asc' | 'desc' | undefined): string {
  if (!sort) return '-date';

  const direction = buildSortDirection(sortDirValue);

  switch (sort) {
    case 'date':
      return `${direction}date`;
    case 'total':
      return `${direction}total`;
    case 'paymentMethod':
      return `${direction}paymentMethod`;
    case 'paymentStatus':
      return `${direction}paymentStatus`;
    case 'deliveryStatus':
      return `${direction}deliveryStatus`;
    case 'seller':
      return `${direction}seller.name`;
    case 'client':
      return `${direction}client.name`;
    case 'zone':
      return `${direction}client.zone.name`;
    case 'items':
      return `${direction}id`;
    default:
      return '-date';
  }
}

async function _getPaginatedSales(
  scope: { sellerId: number } | { ownerId: number },
  filters: SalesListFilters,
  options: SalesListOptions,
): Promise<{
  sales: SaleRow[];
  totalCount: number;
  totalPages: number;
  page: number;
}> {
  const payload = await getPayloadClient();
  const isSeller = 'sellerId' in scope;

  const conditions: Where[] = [
    isSeller ? { seller: { equals: scope.sellerId } } : { owner: { equals: scope.ownerId } },
  ];

  if (filters.dateFrom) {
    conditions.push({ date: { greater_than_equal: filters.dateFrom } });
  }

  if (filters.dateTo) {
    conditions.push({ date: { less_than_equal: filters.dateTo } });
  }

  if (filters.paymentStatus) {
    if (filters.paymentStatus === 'pending') {
      conditions.push({
        paymentStatus: { in: ['pending', 'partially_collected'] },
      });
    } else {
      conditions.push({ paymentStatus: { equals: 'collected' } });
    }
  }

  if (filters.zone !== undefined) {
    conditions.push({ 'client.zone': { equals: filters.zone } });
  }

  if (filters.paymentMethod) {
    if (filters.paymentMethod === '__credit__') {
      conditions.push({ paymentMethod: { equals: null } });
    } else {
      conditions.push({ paymentMethod: { equals: filters.paymentMethod } });
    }
  }

  if (filters.deliveryStatus) {
    conditions.push({ deliveryStatus: { equals: filters.deliveryStatus } });
  }

  const whereClause: Where = conditions.length === 1 ? conditions[0]! : { and: conditions };

  const limit = options.limit ?? 25;
  const page = options.page ?? 1;
  const sort = buildSortField(options.sort, options.sortDir);

  const result = await payload.find({
    collection: 'sales',
    where: whereClause,
    sort,
    depth: 2,
    limit,
    page,
    overrideAccess: true,
    select: {
      id: true,
      date: true,
      seller: { select: { name: true } } as unknown as true,
      client: {
        select: {
          id: true,
          name: true,
          zone: { select: { id: true, name: true } },
        },
      } as unknown as true,
      items: true,
      total: true,
      paymentMethod: true,
      paymentStatus: true,
      amountPaid: true,
      collectedAt: true,
      checkDueDate: true,
      deliveryStatus: true,
      deliveredAt: true,
      notes: true,
    },
  });

  const sales = (result.docs as Sale[]).map((sale: Sale) => {
    const seller = typeof sale.seller === 'object' ? sale.seller : null;
    const sellerId = resolveId(sale.seller) ?? 0;
    const client = sale.client && typeof sale.client === 'object' ? sale.client : null;
    const clientZone = client?.zone && typeof client.zone === 'object' ? client.zone : null;

    const items: SaleItemDetail[] = sale.items.map((item) => {
      const variant = typeof item.variant === 'object' ? item.variant : null;
      const variantId = resolveId(item.variant) ?? 0;
      const product = variant && typeof variant.product === 'object' ? variant.product : null;
      const presentation =
        variant?.presentation && typeof variant.presentation === 'object' ? variant.presentation : null;

      const variantName = formatSaleVariantDisplayName({
        productName: product?.name ?? 'Producto desconocido',
        presentationLabel: presentation?.label ?? undefined,
      });

      return {
        variantId,
        variantName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        subtotal: multiplyMoney(item.quantity, item.unitPrice),
        stockSource: (item.stockSource ?? 'warehouse') as 'warehouse' | 'personal',
      };
    });

    return {
      id: sale.id,
      date: sale.date,
      sellerId,
      sellerName: seller?.name ?? 'Vendedor desconocido',
      clientId: client?.id ?? undefined,
      clientName: client?.name ?? undefined,
      clientZoneId: clientZone?.id ?? undefined,
      clientZoneName: clientZone?.name ?? undefined,
      notes: sale.notes ?? undefined,
      itemCount: sale.items.length,
      total: sale.total,
      paymentMethod: sale.paymentMethod ?? null,
      paymentStatus: (sale.paymentStatus ?? 'pending') as 'pending' | 'partially_collected' | 'collected',
      amountPaid: sale.amountPaid ?? 0,
      collectedAt: sale.collectedAt ?? undefined,
      checkDueDate: sale.checkDueDate ?? undefined,
      deliveryStatus: (sale.deliveryStatus ?? 'pending') as 'pending' | 'delivered',
      deliveredAt: sale.deliveredAt ?? undefined,
      items,
    };
  });

  const totalCount = result.totalDocs;
  const totalPages = result.totalPages;

  return { sales, totalCount, totalPages, page };
}

export async function getPaginatedSales(
  scope: { sellerId: number } | { ownerId: number },
  filters: SalesListFilters,
  options: SalesListOptions,
): Promise<{
  sales: SaleRow[];
  totalCount: number;
  totalPages: number;
  page: number;
}> {
  const tagId = 'sellerId' in scope ? scope.sellerId : scope.ownerId;

  return unstable_cache(
    async () => _getPaginatedSales(scope, filters, options),
    ['paginated-sales', String(tagId), JSON.stringify(filters), JSON.stringify(options)],
    { revalidate: 60 * 2, tags: [cacheTags.sales(tagId)] },
  )();
}

export async function getAllSales(scope: { sellerId: number } | { ownerId: number }): Promise<SaleRow[]> {
  const payload = await getPayloadClient();
  const isSeller = 'sellerId' in scope;

  const result = await payload.find({
    collection: 'sales',
    where: isSeller ? { seller: { equals: scope.sellerId } } : { owner: { equals: scope.ownerId } },
    sort: '-date',
    limit: 1000,
    depth: 2,
    overrideAccess: true,
    select: {
      id: true,
      date: true,
      seller: { select: { name: true } } as unknown as true,
      client: {
        select: {
          id: true,
          name: true,
          zone: { select: { id: true, name: true } },
        },
      } as unknown as true,
      items: true,
      total: true,
      paymentMethod: true,
      paymentStatus: true,
      amountPaid: true,
      collectedAt: true,
      checkDueDate: true,
      deliveryStatus: true,
      deliveredAt: true,
      notes: true,
    },
  });

  return (result.docs as Sale[]).map((sale: Sale) => {
    const seller = typeof sale.seller === 'object' ? sale.seller : null;
    const sellerId = resolveId(sale.seller) ?? 0;
    const client = sale.client && typeof sale.client === 'object' ? sale.client : null;
    const clientZone = client?.zone && typeof client.zone === 'object' ? client.zone : null;

    const items: SaleItemDetail[] = sale.items.map((item) => {
      const variant = typeof item.variant === 'object' ? item.variant : null;
      const variantId = resolveId(item.variant) ?? 0;
      const product = variant && typeof variant.product === 'object' ? variant.product : null;
      const presentation =
        variant?.presentation && typeof variant.presentation === 'object' ? variant.presentation : null;

      const variantName = formatSaleVariantDisplayName({
        productName: product?.name ?? 'Producto desconocido',
        presentationLabel: presentation?.label ?? undefined,
      });

      return {
        variantId,
        variantName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        subtotal: multiplyMoney(item.quantity, item.unitPrice),
        stockSource: (item.stockSource ?? 'warehouse') as 'warehouse' | 'personal',
      };
    });

    return {
      id: sale.id,
      date: sale.date,
      sellerId,
      sellerName: seller?.name ?? 'Vendedor desconocido',
      clientId: client?.id ?? undefined,
      clientName: client?.name ?? undefined,
      clientZoneId: clientZone?.id ?? undefined,
      clientZoneName: clientZone?.name ?? undefined,
      notes: sale.notes ?? undefined,
      itemCount: sale.items.length,
      total: sale.total,
      paymentMethod: sale.paymentMethod ?? null,
      paymentStatus: (sale.paymentStatus ?? 'pending') as 'pending' | 'partially_collected' | 'collected',
      amountPaid: sale.amountPaid ?? 0,
      collectedAt: sale.collectedAt ?? undefined,
      checkDueDate: sale.checkDueDate ?? undefined,
      deliveryStatus: (sale.deliveryStatus ?? 'pending') as 'pending' | 'delivered',
      deliveredAt: sale.deliveredAt ?? undefined,
      items,
    };
  });
}

export async function getSales(filters: {
  sellerId?: number;
  ownerId?: number;
  dateFrom?: string;
}): Promise<SaleRow[]> {
  const payload = await getPayloadClient();

  const conditions: Where[] = [
    filters.sellerId ? { seller: { equals: filters.sellerId } } : { owner: { equals: filters.ownerId } },
  ];
  if (filters.dateFrom) conditions.push({ date: { greater_than_equal: filters.dateFrom } });
  const whereClause: Where = conditions.length === 1 ? conditions[0]! : { and: conditions };

  const result = await payload.find({
    collection: 'sales',
    where: whereClause,
    sort: '-date',
    depth: 2,
    limit: 500,
    overrideAccess: true,
  });

  return (result.docs as Sale[]).map((sale: Sale) => {
    const seller = typeof sale.seller === 'object' ? sale.seller : null;
    const sellerId = resolveId(sale.seller) ?? 0;
    const client = sale.client && typeof sale.client === 'object' ? sale.client : null;
    const clientZone = client?.zone && typeof client.zone === 'object' ? client.zone : null;

    const items: SaleItemDetail[] = sale.items.map((item) => {
      const variant = typeof item.variant === 'object' ? item.variant : null;
      const variantId = resolveId(item.variant) ?? 0;
      const product = variant && typeof variant.product === 'object' ? variant.product : null;
      const presentation =
        variant?.presentation && typeof variant.presentation === 'object' ? variant.presentation : null;

      const variantName = formatSaleVariantDisplayName({
        productName: product?.name ?? 'Producto desconocido',
        presentationLabel: presentation?.label ?? undefined,
      });

      return {
        variantId,
        variantName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        subtotal: multiplyMoney(item.quantity, item.unitPrice),
        stockSource: (item.stockSource ?? 'warehouse') as 'warehouse' | 'personal',
      };
    });

    return {
      id: sale.id,
      date: sale.date,
      sellerId,
      sellerName: seller?.name ?? 'Vendedor desconocido',
      clientId: client?.id ?? undefined,
      clientName: client?.name ?? undefined,
      clientZoneId: clientZone?.id ?? undefined,
      clientZoneName: clientZone?.name ?? undefined,
      notes: sale.notes ?? undefined,
      itemCount: sale.items.length,
      total: sale.total,
      paymentMethod: sale.paymentMethod ?? null,
      paymentStatus: (sale.paymentStatus ?? 'pending') as 'pending' | 'partially_collected' | 'collected',
      amountPaid: sale.amountPaid ?? 0,
      collectedAt: sale.collectedAt ?? undefined,
      checkDueDate: sale.checkDueDate ?? undefined,
      deliveryStatus: (sale.deliveryStatus ?? 'pending') as 'pending' | 'delivered',
      deliveredAt: sale.deliveredAt ?? undefined,
      items,
    };
  });
}

export async function registerPayment(
  saleId: number,
  amount: number,
  paymentMethod: 'cash' | 'transfer' | 'check',
  checkDueDate: string | null,
  callerId: number,
  callerRole: 'owner' | 'seller',
): Promise<void> {
  const payload = await getPayloadClient();
  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) throw new Error('No se pudo iniciar la transacción de base de datos');
  let sale: Sale | null = null;

  try {
    await lockSaleForUpdate(payload.db.sessions, transactionID, saleId);
    sale = (await payload.findByID({
      collection: 'sales',
      id: saleId,
      overrideAccess: true,
      req: { transactionID },
    })) as unknown as Sale | null;
    if (!sale) throw new Error('Venta no encontrada');
    verifySaleAccess(sale, callerId, callerRole);

    const now = new Date().toISOString();
    const currentPaymentStatus = sale.paymentStatus ?? 'pending';
    if (currentPaymentStatus === 'collected') throw new Error('La venta ya fue cobrada');
    const currentAmountPaid = sale.amountPaid ?? 0;
    const remaining = sale.total - currentAmountPaid;
    if (amount <= 0) throw new Error('El monto debe ser mayor a cero');
    if (amount > remaining) throw new Error(`El monto no puede superar el restante (${formatCurrency(remaining)})`);

    const newAmountPaid = currentAmountPaid + amount;
    const isCollected = moneyEquals(newAmountPaid, sale.total) || newAmountPaid > sale.total;
    const newStatus = isCollected ? 'collected' : 'partially_collected';
    const paymentSellerId = resolveId(sale.seller);
    const paymentOwnerId = resolveId(sale.owner);
    if (!paymentSellerId || !paymentOwnerId) throw new Error('La venta no tiene propietario o vendedor válido');

    await payload.create({
      collection: 'sale-payments',
      data: {
        sale: sale.id,
        seller: paymentSellerId,
        owner: paymentOwnerId,
        amount,
        date: now,
        paymentMethod,
        ...(checkDueDate ? { checkDueDate } : {}),
        registeredBy: callerId,
        source: 'live',
      },
      overrideAccess: true,
      req: { transactionID },
    });
    await payload.update({
      collection: 'sales',
      id: saleId,
      data: {
        amountPaid: newAmountPaid,
        paymentStatus: newStatus,
        ...(newStatus === 'collected' ? { collectedAt: now } : {}),
        paymentMethod,
        ...(checkDueDate ? { checkDueDate } : {}),
      } as Partial<Sale>,
      overrideAccess: true,
      req: { transactionID },
    });
    await payload.db.commitTransaction(transactionID);
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID);
    throw error;
  }

  if (!sale) throw new Error('Venta no encontrada');

  const saleOwnerId = resolveId(sale.owner);
  const saleSellerId = resolveId(sale.seller);

  if (callerRole === 'owner') {
    if (saleSellerId) {
      await notifyEvent({
        recipientId: saleSellerId,
        ownerId: callerId,
        type: 'payment_registered',
        title: 'Cobro registrado',
        body: `Tu venta fue cobrada por ${formatCurrency(amount)}`,
        metadata: { saleId, amount },
      });
    }
  } else {
    if (saleOwnerId) {
      const sellerUser = await payload.findByID({
        collection: 'users',
        id: callerId,
        overrideAccess: true,
      });
      const sellerName = sellerUser?.name ?? 'Vendedor';

      await notifyEvent({
        recipientId: saleOwnerId,
        ownerId: saleOwnerId,
        sellerId: callerId,
        type: 'payment_registered',
        title: 'Cobro registrado',
        body: `${sellerName} registró cobro de ${formatCurrency(amount)}`,
        metadata: { saleId, amount, sellerId: callerId },
      });
    }
  }

  try {
    revalidateTag(cacheTags.sales(callerId));
    if (saleOwnerId) {
      revalidateTag(cacheTags.sales(saleOwnerId));
      revalidateTag(cacheTags.dashboard());
      revalidateTag(cacheTags.dashboardPerOwner(saleOwnerId));
      revalidateTag(cacheTags.clientsDebts(saleOwnerId));
      revalidateTag(cacheTags.saleOptions(saleOwnerId));
    }
    if (saleSellerId) {
      revalidateTag(cacheTags.sales(saleSellerId));
    }
  } catch {}
}

function verifySaleAccess(sale: Sale, callerId: number, callerRole: 'owner' | 'seller'): void {
  if (callerRole === 'owner') {
    const saleOwnerId = resolveId(sale.owner);
    if (saleOwnerId !== callerId) throw new Error('No autorizado');
  } else {
    const saleSellerId = resolveId(sale.seller);
    if (saleSellerId !== callerId) throw new Error('No autorizado');
  }
}

async function restoreItemStock(
  payload: Awaited<ReturnType<typeof getPayloadClient>>,
  item: {
    variant: number | { id: number };
    quantity: number;
    stockSource?: string | null;
  },
  saleSellerId: number,
  ownerId: number,
  reason: string,
  transactionID: string | number,
): Promise<void> {
  const variantId = resolveId(item.variant) ?? 0;

  if (item.stockSource !== 'personal') {
    const variant = await payload.findByID({
      collection: 'product-variants',
      id: variantId,
      overrideAccess: true,
      req: { transactionID },
    });
    if (!variant || resolveId(variant.owner) !== ownerId) throw new Error('Variante no encontrada');
    const newStock = variant.stock + item.quantity;
    await payload.update({
      collection: 'product-variants',
      id: variantId,
      data: { stock: newStock },
      overrideAccess: true,
      req: { transactionID },
    });
    await payload.create({
      collection: 'stock-movements',
      data: {
        variant: variantId,
        type: 'sale_cancelled' as const,
        quantity: item.quantity,
        previousStock: variant.stock,
        newStock,
        reason,
        owner: ownerId,
        createdBy: saleSellerId,
      },
      overrideAccess: true,
      req: { transactionID },
    });
  } else {
    const { docs } = await payload.find({
      collection: 'mobile-seller-inventory',
      where: {
        and: [{ owner: { equals: ownerId } }, { seller: { equals: saleSellerId } }, { variant: { equals: variantId } }],
      },
      limit: 1,
      overrideAccess: true,
      req: { transactionID },
    });
    if (!docs[0]) throw new Error('No se encontró el inventario personal de la venta');
    const newQty = docs[0].quantity + item.quantity;
    await payload.update({
      collection: 'mobile-seller-inventory',
      id: docs[0].id,
      data: { quantity: newQty },
      overrideAccess: true,
      req: { transactionID },
    });
    await payload.create({
      collection: 'stock-movements',
      data: {
        variant: variantId,
        type: 'sale_cancelled' as const,
        quantity: item.quantity,
        previousStock: docs[0].quantity,
        newStock: newQty,
        reason,
        mobileSeller: saleSellerId,
        owner: ownerId,
        createdBy: saleSellerId,
      },
      overrideAccess: true,
      req: { transactionID },
    });
  }
}

export async function deleteSale(saleId: number, callerId: number, callerRole: 'owner' | 'seller'): Promise<void> {
  const payload = await getPayloadClient();

  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) {
    throw new Error('No se pudo iniciar la transacción de base de datos');
  }

  try {
    await lockSaleForUpdate(payload.db.sessions, transactionID, saleId);
    const sale = await payload.findByID({
      collection: 'sales',
      id: saleId,
      depth: 1,
      overrideAccess: true,
      req: { transactionID },
    });

    if (!sale) throw new Error('Venta no encontrada');
    verifySaleAccess(sale as Sale, callerId, callerRole);

    const saleSellerId = resolveId(sale.seller) ?? callerId;
    const saleOwnerId = resolveId(sale.owner) ?? callerId;

    const payments = await payload.find({
      collection: 'sale-payments',
      where: { sale: { equals: saleId } },
      limit: 10000,
      overrideAccess: true,
      req: { transactionID },
    });

    for (const payment of payments.docs) {
      await payload.delete({
        collection: 'sale-payments',
        id: payment.id,
        overrideAccess: true,
        req: { transactionID },
      });
    }

    await lockStockForUpdate(
      payload.db.sessions,
      transactionID,
      saleOwnerId,
      sale.items.map((item) => resolveId(item.variant) ?? 0),
      saleSellerId,
    );
    for (const item of sale.items) {
      await restoreItemStock(payload, item, saleSellerId, saleOwnerId, `Venta #${saleId} eliminada`, transactionID);
    }

    await payload.delete({
      collection: 'sales',
      id: saleId,
      overrideAccess: true,
      req: { transactionID },
    });

    await payload.db.commitTransaction(transactionID);
    await publishStockRefresh(saleOwnerId);

    try {
      revalidateTag(cacheTags.sales(callerId));
      if (saleSellerId) revalidateTag(cacheTags.sales(saleSellerId));
      if (saleOwnerId) {
        revalidateTag(cacheTags.sales(saleOwnerId));
        revalidateTag(cacheTags.dashboard());
        revalidateTag(cacheTags.clientsDebts(saleOwnerId));
      }
    } catch {}
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID);
    throw error;
  }
}

export async function editSaleFull(
  saleId: number,
  callerId: number,
  callerRole: 'owner' | 'seller',
  data: SaleValues,
): Promise<void> {
  const payload = await getPayloadClient();

  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) {
    throw new Error('No se pudo iniciar la transacción de base de datos');
  }

  try {
    await lockSaleForUpdate(payload.db.sessions, transactionID, saleId);
    const sale = await payload.findByID({
      collection: 'sales',
      id: saleId,
      depth: 1,
      overrideAccess: true,
      req: { transactionID },
    });

    if (!sale) throw new Error('Venta no encontrada');
    verifySaleAccess(sale as Sale, callerId, callerRole);

    const saleSellerId = resolveId(sale.seller) ?? callerId;
    const saleOwnerId = resolveId(sale.owner) ?? callerId;

    const editVariantIds = data.items.map((item) => item.variantId);
    await lockStockForUpdate(
      payload.db.sessions,
      transactionID,
      saleOwnerId,
      [...sale.items.map((item) => resolveId(item.variant) ?? 0), ...editVariantIds],
      saleSellerId,
    );
    for (const item of sale.items) {
      await restoreItemStock(
        payload,
        item,
        saleSellerId,
        saleOwnerId,
        `Edición venta #${saleId} — reversión`,
        transactionID,
      );
    }

    const editVariantsResult = await payload.find({
      collection: 'product-variants',
      where: { and: [{ owner: { equals: saleOwnerId } }, { id: { in: editVariantIds } }] },
      depth: 1,
      limit: editVariantIds.length,
      overrideAccess: true,
      req: { transactionID },
    });
    const editVariantMap = new Map(editVariantsResult.docs.map((v) => [v.id, { ...v }]));

    const editPersonalItems = data.items.filter((item) => item.stockSource === 'personal');
    const editInventoryMap = new Map<number, { id: number; quantity: number }>();
    if (editPersonalItems.length > 0) {
      const editPersonalVariantIds = editPersonalItems.map((item) => item.variantId);
      const editInventoryResult = await payload.find({
        collection: 'mobile-seller-inventory',
        where: {
          and: [
            { owner: { equals: saleOwnerId } },
            { seller: { equals: saleSellerId } },
            { variant: { in: editPersonalVariantIds } },
          ],
        },
        limit: editPersonalVariantIds.length,
        overrideAccess: true,
        req: { transactionID },
      });
      for (const inv of editInventoryResult.docs) {
        const variantId = typeof inv.variant === 'number' ? inv.variant : inv.variant.id;
        editInventoryMap.set(variantId, { id: inv.id, quantity: inv.quantity });
      }
    }

    for (const item of data.items) {
      const variant = editVariantMap.get(item.variantId);
      if (!variant) throw new Error(`Variante ${item.variantId} no encontrada`);

      if (item.stockSource === 'warehouse') {
        if (variant.stock < item.quantity) {
          throw new Error(
            `Stock insuficiente en depósito para ${variant.code ?? item.variantId}. ` +
              `Disponible: ${variant.stock}, requerido: ${item.quantity}`,
          );
        }
        const previousStock = variant.stock;
        const newStock = previousStock - item.quantity;
        variant.stock = newStock;
        await payload.update({
          collection: 'product-variants',
          id: item.variantId,
          data: { stock: newStock },
          overrideAccess: true,
          req: { transactionID },
        });
        await payload.create({
          collection: 'stock-movements',
          data: {
            variant: item.variantId,
            type: 'sale_edit' as const,
            quantity: -item.quantity,
            previousStock,
            newStock,
            reason: `Edición venta #${saleId}`,
            owner: saleOwnerId,
            createdBy: callerId,
          },
          overrideAccess: true,
          req: { transactionID },
        });
      } else {
        const inventoryRecord = editInventoryMap.get(item.variantId);
        if (!inventoryRecord || inventoryRecord.quantity < item.quantity) {
          throw new Error(
            `Stock insuficiente en inventario personal para ${variant.code ?? item.variantId}. ` +
              `Disponible: ${inventoryRecord?.quantity ?? 0}, requerido: ${item.quantity}`,
          );
        }
        const previousQuantity = inventoryRecord.quantity;
        const newMobileStock = previousQuantity - item.quantity;
        inventoryRecord.quantity = newMobileStock;
        await payload.update({
          collection: 'mobile-seller-inventory',
          id: inventoryRecord.id,
          data: { quantity: newMobileStock },
          overrideAccess: true,
          req: { transactionID },
        });
        await payload.create({
          collection: 'stock-movements',
          data: {
            variant: item.variantId,
            type: 'sale_edit' as const,
            quantity: -item.quantity,
            previousStock: previousQuantity,
            newStock: newMobileStock,
            reason: `Edición venta #${saleId}`,
            mobileSeller: saleSellerId,
            owner: saleOwnerId,
            createdBy: callerId,
          },
          overrideAccess: true,
          req: { transactionID },
        });
      }
    }

    const newTotal = roundMoney(data.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
    const amountPaid = sale.amountPaid ?? 0;

    const isCollected = moneyEquals(amountPaid, newTotal) || amountPaid > newTotal;
    const newPaymentStatus = isCollected ? 'collected' : amountPaid > 0 ? 'partially_collected' : 'pending';

    const isImmediate = data.paymentMethod !== 'credit';

    const updateData: Record<string, unknown> = {
      items: data.items.map((item) => ({
        variant: item.variantId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        stockSource: item.stockSource,
      })),
      total: newTotal,
      ...(data.clientId ? { client: data.clientId } : { client: null }),
      notes: data.notes ?? null,
      ...(isImmediate
        ? { paymentMethod: data.paymentMethod as 'cash' | 'transfer' | 'check' }
        : { paymentMethod: null }),
      ...(data.checkDueDate ? { checkDueDate: data.checkDueDate } : { checkDueDate: null }),
      paymentStatus: newPaymentStatus,
    };

    await payload.update({
      collection: 'sales',
      id: saleId,
      data: updateData as Partial<Sale>,
      overrideAccess: true,
      req: { transactionID },
    });

    await payload.db.commitTransaction(transactionID);
    await publishStockRefresh(saleOwnerId);

    try {
      revalidateTag(cacheTags.sales(callerId));
      if (saleSellerId) revalidateTag(cacheTags.sales(saleSellerId));
      if (saleOwnerId) {
        revalidateTag(cacheTags.sales(saleOwnerId));
        revalidateTag(cacheTags.dashboard());
        revalidateTag(cacheTags.clientsDebts(saleOwnerId));
      }
    } catch {}
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID);
    throw error;
  }
}

export async function markAsDelivered(saleId: number, callerId: number, callerRole: 'owner' | 'seller'): Promise<void> {
  const payload = await getPayloadClient();

  const sale = await payload.findByID({
    collection: 'sales',
    id: saleId,
    overrideAccess: true,
  });

  if (!sale) throw new Error('Venta no encontrada');

  verifySaleAccess(sale as Sale, callerId, callerRole);

  if (sale.deliveryStatus === 'delivered') throw new Error('La venta ya fue marcada como entregada');

  await payload.update({
    collection: 'sales',
    id: saleId,
    data: {
      deliveryStatus: 'delivered',
      deliveredAt: new Date().toISOString(),
    } as Partial<Sale>,
    overrideAccess: true,
  });

  try {
    revalidateTag(cacheTags.sales(callerId));
    revalidateTag(cacheTags.dashboard());
    revalidateTag(cacheTags.dashboardPerOwner(callerId));
  } catch {}
}

export async function getSaleOptionsForOwner(
  sellerId: number,
  ownerId: number,
  forceRefresh = false,
): Promise<SaleOptions> {
  return getSaleOptions(sellerId, ownerId, forceRefresh);
}

async function _getProductDemandSummary(ownerId: number): Promise<Record<number, VariantDemandSummary>> {
  const payload = await getPayloadClient();

  const thirteenMonthsAgo = new Date();
  thirteenMonthsAgo.setMonth(thirteenMonthsAgo.getMonth() - 13);

  const result = await payload.find({
    collection: 'sales',
    where: {
      and: [{ owner: { equals: ownerId } }, { date: { greater_than_equal: thirteenMonthsAgo.toISOString() } }],
    },
    depth: 0,
    limit: 10000,
    overrideAccess: true,
  });

  const demandMap: Record<number, VariantDemandSummary> = {};

  for (const sale of result.docs) {
    for (const item of sale.items) {
      const variantId = resolveId(item.variant) ?? 0;
      const existing = demandMap[variantId];
      if (!existing) {
        demandMap[variantId] = {
          lastSoldAt: sale.date,
          totalUnits: item.quantity,
        };
      } else {
        existing.totalUnits += item.quantity;
        if (sale.date > (existing.lastSoldAt ?? '')) {
          existing.lastSoldAt = sale.date;
        }
      }
    }
  }

  return demandMap;
}

export async function getProductDemandSummary(ownerId: number): Promise<Record<number, VariantDemandSummary>> {
  return unstable_cache(async () => _getProductDemandSummary(ownerId), ['product-demand-summary', String(ownerId)], {
    revalidate: 60 * 5,
    tags: [cacheTags.productDemand(ownerId)],
  })();
}

async function _getVariantSalesHistory(variantId: number, ownerId: number): Promise<VariantSalesHistory> {
  const payload = await getPayloadClient();

  const now = new Date();
  const twelveMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 12, 1);

  const result = await payload.find({
    collection: 'sales',
    where: {
      and: [
        { owner: { equals: ownerId } },
        { 'items.variant': { equals: variantId } },
        { date: { greater_than_equal: twelveMonthsAgo.toISOString() } },
      ],
    },
    depth: 0,
    limit: 10000,
    overrideAccess: true,
  });

  const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const previousMonthKey = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;

  const monthly: MonthlyDemand[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    monthly.push({
      month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      units: 0,
      revenue: 0,
    });
  }

  const monthMap = new Map<string, MonthlyDemand>();
  for (const m of monthly) monthMap.set(m.month, m);

  const prevMonthEntry: MonthlyDemand = {
    month: previousMonthKey,
    units: 0,
    revenue: 0,
  };
  if (!monthMap.has(previousMonthKey)) monthMap.set(previousMonthKey, prevMonthEntry);

  let lastSoldAt: string | null = null;
  let totalUnits = 0;
  let totalRevenue = 0;

  for (const sale of result.docs) {
    const saleDate = new Date(sale.date);
    const saleMonth = `${saleDate.getFullYear()}-${String(saleDate.getMonth() + 1).padStart(2, '0')}`;

    for (const item of sale.items) {
      const itemVariantId = resolveId(item.variant) ?? 0;
      if (itemVariantId !== variantId) continue;

      const itemRevenue = item.quantity * item.unitPrice;

      if (saleMonth !== previousMonthKey) {
        totalUnits += item.quantity;
        totalRevenue += itemRevenue;
      }

      if (!lastSoldAt || sale.date > lastSoldAt) {
        lastSoldAt = sale.date;
      }

      const entry = monthMap.get(saleMonth);
      if (entry) {
        entry.units += item.quantity;
        entry.revenue += itemRevenue;
      }
    }
  }

  const currentMonth: MonthSummary = monthMap.get(currentMonthKey) ?? {
    units: 0,
    revenue: 0,
  };
  const previousMonth: MonthSummary = monthMap.get(previousMonthKey) ?? {
    units: 0,
    revenue: 0,
  };

  return {
    variantId,
    lastSoldAt,
    totalUnits,
    totalRevenue,
    monthly,
    currentMonth,
    previousMonth,
  };
}

export async function getVariantSalesHistory(variantId: number, ownerId: number): Promise<VariantSalesHistory> {
  return unstable_cache(
    async () => _getVariantSalesHistory(variantId, ownerId),
    ['product-demand-history', String(variantId), String(ownerId)],
    { revalidate: 60 * 5, tags: [cacheTags.productDemand(ownerId)] },
  )();
}
