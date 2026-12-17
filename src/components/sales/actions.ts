'use server';

import { getClients } from '@/app/services/clients';
import {
  createSale,
  deleteSale,
  editSaleFull,
  getPaginatedSales,
  getSaleOptions,
  getSaleOptionsForOwner,
  markAsDelivered,
  registerPayment,
} from '@/app/services/sales';
import { createSaleAndMap } from '@/lib/created-sale-share';
import {
  assertAnyUserCapability,
  assertUserCapability,
  hasCapability,
  resolveUserEntitlementContext,
} from '@/lib/entitlements/guards';
import { getCurrentUser } from '@/lib/payload';
import { actionClient } from '@/lib/safe-action';
import { collectSaleSchema } from '@/schemas/sales/collect-sale-schema';
import { deleteSaleSchema } from '@/schemas/sales/delete-sale-schema';
import { editSaleFullSchema } from '@/schemas/sales/edit-sale-full-schema';
import { markAsDeliveredSchema } from '@/schemas/sales/mark-as-delivered-schema';
import { sellerSelectionSchema, saleOptionsSchema, type SaleOptionsValues } from '@/schemas/sales/sale-options-schema';
import { saleSchema } from '@/schemas/sales/sale-schema';
import { getSalesListSchema } from '@/schemas/sales/sales-list-schema';

export const getSellerSaleOptionsAction = actionClient.schema(saleOptionsSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || user.role !== 'seller') {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  const ownerId = typeof user.owner === 'number' ? user.owner : user.owner?.id;

  if (!ownerId) {
    throw new Error('El vendedor no tiene un dueño asignado');
  }

  const options = await getSaleOptions(user.id, ownerId, parsedInput?.forceRefresh);

  return { success: true, ...options };
});

export async function getSaleOptionsAction(input?: SaleOptionsValues) {
  return getSellerSaleOptionsAction(input);
}

export const getSaleOptionsForOwnerAction = actionClient
  .schema(sellerSelectionSchema)
  .action(async ({ parsedInput }) => {
    const user = await getCurrentUser();

    if (!user || user.role !== 'owner') {
      throw new Error('No autorizado');
    }

    await assertUserCapability(user, 'sale.create');

    const options = await getSaleOptionsForOwner(parsedInput.sellerId, user.id, true);

    return { success: true, ...options };
  });

export const getOwnerSaleOptionsAction = actionClient.schema(saleOptionsSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || user.role !== 'owner') {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  const options = await getSaleOptions(user.id, user.id, parsedInput?.forceRefresh);

  return { success: true, ...options };
});

export async function getSaleOptionsAsOwnerAction(input?: SaleOptionsValues) {
  return getOwnerSaleOptionsAction(input);
}

const PAYLOAD_FIELD_LABELS: Record<string, string> = {
  Monto: 'El monto debe ser mayor a 0',
};

function translateSaleCreationError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);

  const fieldInvalid = /^The following field is invalid: (.+)$/.exec(raw);
  if (fieldInvalid) {
    const field = fieldInvalid[1]?.trim();
    if (field && PAYLOAD_FIELD_LABELS[field]) {
      return PAYLOAD_FIELD_LABELS[field];
    }
    return `El campo "${field ?? 'desconocido'}" es inválido`;
  }

  if (raw.startsWith('Stock insuficiente')) {
    return raw;
  }

  if (raw.startsWith('No se pudo iniciar la transacción')) {
    return 'No se pudo registrar la venta. Intentá nuevamente en unos segundos.';
  }

  return 'No se pudo registrar la venta. Verificá los datos e intentá nuevamente.';
}

export const createSaleAction = actionClient.schema(saleSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || (user.role !== 'seller' && user.role !== 'owner')) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  if (parsedInput.paymentMethod === 'credit') {
    await assertUserCapability(user, 'sale.credit');
    if (!parsedInput.clientId) {
      throw new Error('Las ventas a crédito requieren un cliente');
    }
  }

  const entitlementContext = await resolveUserEntitlementContext(user);
  const canUsePersonalStock = hasCapability(
    user,
    entitlementContext.dbSnapshot,
    'inventory.mobile',
    entitlementContext.entitlementState,
  );
  if (!canUsePersonalStock && parsedInput.items.some((item) => item.stockSource === 'personal')) {
    throw new Error('No autorizado');
  }

  let ownerId = user.id;
  if (user.role === 'seller') {
    ownerId = typeof user.owner === 'number' ? user.owner : (user.owner?.id ?? 0);

    if (!ownerId) {
      throw new Error('El vendedor no tiene un dueño asignado');
    }
  }

  try {
    const sale = await createSaleAndMap(createSale, user.id, ownerId, parsedInput);
    return { success: true, sale };
  } catch (error) {
    throw new Error(translateSaleCreationError(error));
  }
});

export const registerSalePaymentAction = actionClient.schema(collectSaleSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || (user.role !== 'owner' && user.role !== 'seller')) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.collect');

  const callerRole = user.role as 'owner' | 'seller';
  await registerPayment(
    parsedInput.saleId,
    parsedInput.amount,
    parsedInput.paymentMethod,
    parsedInput.checkDueDate ?? null,
    user.id,
    callerRole,
  );

  return { success: true };
});

export const deleteSaleAction = actionClient.schema(deleteSaleSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || (user.role !== 'owner' && user.role !== 'seller')) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  const callerRole = user.role as 'owner' | 'seller';
  await deleteSale(parsedInput.saleId, user.id, callerRole);

  return { success: true };
});

export const editSaleFullAction = actionClient.schema(editSaleFullSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || (user.role !== 'owner' && user.role !== 'seller')) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  if (parsedInput.paymentMethod === 'credit') {
    await assertUserCapability(user, 'sale.credit');
    if (!parsedInput.clientId) {
      throw new Error('Las ventas a crédito requieren un cliente');
    }
  }

  const entitlementContext = await resolveUserEntitlementContext(user);
  const canUsePersonalStock = hasCapability(
    user,
    entitlementContext.dbSnapshot,
    'inventory.mobile',
    entitlementContext.entitlementState,
  );
  if (!canUsePersonalStock && parsedInput.items.some((item) => item.stockSource === 'personal')) {
    throw new Error('No autorizado');
  }

  const { saleId, ...saleData } = parsedInput;
  const callerRole = user.role as 'owner' | 'seller';
  await editSaleFull(saleId, user.id, callerRole, saleData);

  return { success: true };
});

export const getClientsForOwnerAction = actionClient.action(async () => {
  const user = await getCurrentUser();

  if (!user || user.role !== 'owner') {
    throw new Error('No autorizado');
  }

  await assertAnyUserCapability(user, ['client.read', 'client.manage']);

  const clients = await getClients({ ownerId: user.id });

  return {
    success: true,
    clients: clients.map((c) => ({ id: c.id, name: c.name })),
  };
});

export const markAsDeliveredAction = actionClient.schema(markAsDeliveredSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user || (user.role !== 'owner' && user.role !== 'seller')) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  const callerRole = user.role as 'owner' | 'seller';
  await markAsDelivered(parsedInput.saleId, user.id, callerRole);

  return { success: true };
});

export const getSalesAction = actionClient.schema(getSalesListSchema).action(async ({ parsedInput }) => {
  const user = await getCurrentUser();

  if (!user) {
    throw new Error('No autorizado');
  }

  await assertUserCapability(user, 'sale.create');

  const filters = {
    dateFrom: parsedInput.dateFrom,
    dateTo: parsedInput.dateTo,
    paymentStatus: parsedInput.paymentStatus,
    zone: parsedInput.zone,
    paymentMethod: parsedInput.paymentMethod,
    deliveryStatus: parsedInput.deliveryStatus,
  };

  const options = {
    page: parsedInput.page,
    limit: parsedInput.limit,
    sort: parsedInput.sort,
    sortDir: parsedInput.sortDir,
  };

  if (user.role === 'seller') {
    const result = await getPaginatedSales({ sellerId: user.id }, filters, options);
    return { success: true, ...result };
  }

  if (user.role === 'owner') {
    const result = await getPaginatedSales({ ownerId: user.id }, filters, options);
    return { success: true, ...result };
  }

  throw new Error('No autorizado');
});
