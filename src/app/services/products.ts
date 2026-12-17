import { revalidateTag, unstable_cache } from 'next/cache';
import type { Where } from 'payload';

import { cacheTags } from '@/lib/cache-tags';
import { acquireTenantLock, type LockContext, type LockDependencies } from '@/lib/entitlements/locks';
import { countProducts, snapshotQuotas, type CountContext, type CountDependencies } from '@/lib/entitlements/quotas';
import { resolveId } from '@/lib/payload-utils';
import { publishStockRefresh } from '@/lib/publish-stock-refresh';
import { assertExpectedStock, lockProductForEdit, lockStockForUpdate } from '@/lib/stock-locks';
import type {
  Brand,
  Category,
  Product,
  ProductVariant,
  Presentation,
  Quality,
  TenantEntitlementSnapshot,
  User,
} from '@/payload-types';
import type { ProductEditValues } from '@/schemas/products/product-edit-schema';

import { createVariantWithQuota } from './variants';

export { createVariantWithQuota };

async function getPayloadClient() {
  const payload = await import('@/lib/payload');
  return payload.getPayloadClient();
}

export interface PopulatedProductVariant extends Omit<ProductVariant, 'product' | 'presentation'> {
  product: Product & {
    brand?: Brand;
    category?: Category;
    quality?: Quality;
  };
  presentation: Presentation | null;
}

export interface CreateProductData {
  name: string;
  description?: string;
  brand?: number;
  category?: number;
  quality?: number;
  image?: number;
}

export interface UpdateProductData {
  name?: string;
  description?: string;
  brand?: number | null;
  category?: number | null;
  quality?: number | null;
  image?: number | null;
}

export interface ProductFilters {
  search?: string;
  brand?: number;
  category?: number;
  quality?: number;
}

export async function getProducts(
  ownerId: number,
  filters?: ProductFilters,
  options?: {
    limit?: number;
    page?: number;
    sort?: string;
  },
): Promise<{
  docs: Product[];
  totalDocs: number;
  totalPages: number;
  page: number;
}> {
  const payload = await getPayloadClient();

  const where: Where = {
    owner: { equals: ownerId },
  };

  if (filters?.search) {
    where.or = [{ name: { contains: filters.search } }, { description: { contains: filters.search } }];
  }

  if (filters?.brand !== undefined) {
    where.brand = { equals: filters.brand };
  }
  if (filters?.category !== undefined) {
    where.category = { equals: filters.category };
  }
  if (filters?.quality !== undefined) {
    where.quality = { equals: filters.quality };
  }

  const result = await payload.find({
    collection: 'products',
    where,
    limit: options?.limit || 10,
    page: options?.page || 1,
    sort: options?.sort || 'name',
    depth: 2,
    overrideAccess: true,
  });

  return {
    docs: result.docs,
    totalDocs: result.totalDocs,
    totalPages: result.totalPages,
    page: result.page!,
  };
}

export async function getProductById(id: number): Promise<Product | null> {
  const payload = await getPayloadClient();

  try {
    const product = await payload.findByID({
      collection: 'products',
      id,
      depth: 2,
      overrideAccess: true,
    });
    return product;
  } catch {
    return null;
  }
}

export async function createProduct(data: CreateProductData, ownerId: number): Promise<Product> {
  const payload = await getPayloadClient();

  const product = await payload.create({
    collection: 'products',
    data: {
      ...data,
      owner: ownerId,
    },
    overrideAccess: true,
  });

  try {
    revalidateTag(cacheTags.products(ownerId));
    revalidateTag(cacheTags.saleOptions(ownerId));
  } catch {}
  return product;
}

export async function updateProduct(id: number, data: UpdateProductData, ownerId: number): Promise<Product> {
  const payload = await getPayloadClient();

  const existing = await payload.findByID({
    collection: 'products',
    id,
    depth: 0,
    overrideAccess: true,
  });
  if (!existing || resolveId(existing.owner) !== ownerId) {
    throw new Error('Producto no encontrado');
  }

  const product = await payload.update({
    collection: 'products',
    id,
    data,
    overrideAccess: true,
  });

  const productOwnerId = resolveId(product.owner) ?? 0;
  try {
    revalidateTag(cacheTags.products(productOwnerId));
    revalidateTag(cacheTags.saleOptions(productOwnerId));
  } catch {}
  return product;
}

export async function deleteProduct(id: number, ownerId: number): Promise<void> {
  const payload = await getPayloadClient();

  const existingProduct = await payload.findByID({
    collection: 'products',
    id,
    depth: 0,
    overrideAccess: true,
  });

  if (resolveId(existingProduct.owner) !== ownerId) {
    throw new Error('Producto no encontrado');
  }

  const variants = await payload.find({
    collection: 'product-variants',
    where: { product: { equals: id } },
    overrideAccess: true,
    limit: 1000,
    depth: 0,
  });

  if (variants.docs.length > 0) {
    const variantIds = variants.docs.map((v) => v.id);

    const { totalDocs } = await payload.find({
      collection: 'sales',
      where: { 'items.variant': { in: variantIds } },
      limit: 1,
      overrideAccess: true,
    });

    if (totalDocs > 0) {
      throw new Error('No se puede eliminar el producto porque tiene ventas asociadas.');
    }

    await Promise.all(
      variants.docs.map((variant) =>
        Promise.all([
          payload.delete({
            collection: 'stock-movements',
            where: { variant: { equals: variant.id } },
            overrideAccess: true,
          }),
          payload.delete({
            collection: 'mobile-seller-inventory',
            where: { variant: { equals: variant.id } },
            overrideAccess: true,
          }),
          payload.delete({
            collection: 'product-variants',
            id: variant.id,
            overrideAccess: true,
          }),
        ]),
      ),
    );
  }

  await payload.delete({
    collection: 'products',
    id,
    overrideAccess: true,
  });

  const productOwnerId = resolveId(existingProduct.owner) ?? 0;
  try {
    revalidateTag(cacheTags.products(productOwnerId));
    revalidateTag(cacheTags.saleOptions(productOwnerId));
    revalidateTag(cacheTags.history(productOwnerId));
  } catch {}
}

export type CreateVariantData = Omit<ProductVariant, 'id' | 'createdAt' | 'updatedAt' | 'owner'>;

export interface UpdateVariantData {
  code?: string;
  presentation?: number | null;
  stock?: number;
  expectedStock?: number;
  minimumStock?: number;
  costPrice?: number;
  profitMargin?: number;
}

export async function getVariantsByProduct(productId: number, ownerId: number): Promise<ProductVariant[]> {
  const payload = await getPayloadClient();

  const result = await payload.find({
    collection: 'product-variants',
    where: {
      and: [{ product: { equals: productId } }, { owner: { equals: ownerId } }],
    },
    sort: 'presentation',
    depth: 1,
    overrideAccess: true,
  });

  return result.docs;
}

export async function getVariantById(id: number): Promise<ProductVariant | null> {
  const payload = await getPayloadClient();

  try {
    const variant = await payload.findByID({
      collection: 'product-variants',
      id,
      overrideAccess: true,
    });
    return variant;
  } catch {
    return null;
  }
}

export async function createVariant(data: CreateVariantData, ownerId: number): Promise<ProductVariant> {
  const payload = await getPayloadClient();

  const variant = await payload.create({
    collection: 'product-variants',
    data: { ...data, owner: ownerId },
    overrideAccess: true,
  });

  try {
    revalidateTag(cacheTags.products(ownerId));
    revalidateTag(cacheTags.saleOptions(ownerId));
  } catch {}
  return variant;
}

async function writeLockedVariant(
  payload: Awaited<ReturnType<typeof getPayloadClient>>,
  existing: ProductVariant,
  data: UpdateVariantData,
  ownerId: number,
  transactionID: string | number,
): Promise<ProductVariant> {
  const id = existing.id;
  const { expectedStock, stock, code, presentation, minimumStock, costPrice, profitMargin } = data;
  if (stock !== undefined) assertExpectedStock(expectedStock, existing.stock);
  const fields = {
    ...(stock !== undefined && { stock }),
    ...(code !== undefined && { code }),
    ...(presentation !== undefined && { presentation }),
    ...(minimumStock !== undefined && { minimumStock }),
    ...(costPrice !== undefined && { costPrice }),
    ...(profitMargin !== undefined && { profitMargin }),
  };
  if (!Object.keys(fields).length) return existing;

  const variant = await payload.update({
    collection: 'product-variants',
    id,
    data: fields,
    overrideAccess: true,
    req: { transactionID },
  });

  if (variant.stock !== existing.stock) {
    await payload.create({
      collection: 'stock-movements',
      data: {
        variant: id,
        type: 'adjustment',
        quantity: variant.stock - existing.stock,
        previousStock: existing.stock,
        newStock: variant.stock,
        reason: 'Edición de producto',
        owner: ownerId,
        createdBy: ownerId,
      },
      overrideAccess: true,
      req: { transactionID },
    });
  }

  return variant;
}

export async function updateVariant(id: number, data: UpdateVariantData, ownerId: number): Promise<ProductVariant> {
  const payload = await getPayloadClient();
  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) {
    throw new Error('No se pudo iniciar la transacción de base de datos');
  }

  let variant: ProductVariant;
  let stockChanged = false;

  try {
    await lockStockForUpdate(payload.db.sessions, transactionID, ownerId, [id]);
    const existing = await payload.findByID({
      collection: 'product-variants',
      id,
      depth: 0,
      overrideAccess: true,
      req: { transactionID },
    });
    if (!existing || resolveId(existing.owner) !== ownerId) {
      throw new Error('Variante no encontrada');
    }

    variant = await writeLockedVariant(payload, existing, data, ownerId, transactionID);
    stockChanged = variant.stock !== existing.stock;
    await payload.db.commitTransaction(transactionID);
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID);
    throw error;
  }

  if (stockChanged) {
    await publishStockRefresh(ownerId, true);
  } else {
    try {
      revalidateTag(cacheTags.products(ownerId));
      revalidateTag(cacheTags.saleOptions(ownerId));
    } catch {}
  }
  return variant;
}

async function checkEditReferences(
  payload: Awaited<ReturnType<typeof getPayloadClient>>,
  ownerId: number,
  input: ProductEditValues,
  transactionID: string | number,
) {
  const { brand, category, quality, image } = input.product;
  const presentations = [...input.updates, ...input.additions].map((item) => item.presentation);
  const references: {
    collection: 'brands' | 'categories' | 'qualities' | 'media' | 'presentations';
    ids: (number | null | undefined)[];
  }[] = [
    { collection: 'brands', ids: [brand] },
    { collection: 'categories', ids: [category] },
    { collection: 'qualities', ids: [quality] },
    { collection: 'media', ids: [image] },
    { collection: 'presentations', ids: presentations },
  ];
  for (const { collection, ids } of references) {
    const selected = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
    if (!selected.length) continue;
    const tenantField = collection === 'media' ? 'tenant' : 'owner';
    const result = await payload.find({
      collection,
      where: { and: [{ [tenantField]: { equals: ownerId } }, { id: { in: selected } }] },
      depth: 0,
      limit: 1,
      overrideAccess: true,
      req: { transactionID },
    });
    if (result.totalDocs !== selected.length) throw new Error('La selección no pertenece a este negocio.');
  }
}

export async function saveProductEdit(ownerId: number, input: ProductEditValues): Promise<Product> {
  const payload = await getPayloadClient();
  const { product, updates, additions, deletions } = input;
  const variantIds = [...updates, ...deletions].map((variant) => variant.id);
  if (new Set(variantIds).size !== variantIds.length || additions.some((item) => item.product !== product.id)) {
    throw new Error('Las variantes no corresponden al producto');
  }

  const dependencies = await defaultProductQuotaDependencies(ownerId, payload);
  const { transactionID } = dependencies;
  const req = { transactionID };
  let saved: Product;
  try {
    await lockProductForEdit(payload.db.sessions, transactionID, ownerId, product.id, additions.length > 0);
    await lockStockForUpdate(payload.db.sessions, transactionID, ownerId, variantIds);
    await checkEditReferences(payload, ownerId, input, transactionID);
    const variants = new Map<number, ProductVariant>();
    if (variantIds.length) {
      const { docs } = await payload.find({
        collection: 'product-variants',
        where: {
          and: [{ owner: { equals: ownerId } }, { product: { equals: product.id } }, { id: { in: variantIds } }],
        },
        limit: variantIds.length,
        depth: 0,
        overrideAccess: true,
        req,
      });
      for (const variant of docs) variants.set(variant.id, variant);
    }

    const linkedCollections: Array<'sales' | 'mobile-seller-inventory' | 'stock-movements' | 'budgets'> = [
      'sales',
      'mobile-seller-inventory',
      'stock-movements',
      'budgets',
    ];
    for (const item of deletions) {
      const variant = variants.get(item.id);
      if (!variant) throw new Error('Variante no encontrada');
      assertExpectedStock(item.expectedStock, variant.stock);
      for (const collection of linkedCollections) {
        const field = collection === 'budgets' || collection === 'sales' ? 'items.variant' : 'variant';
        const linked = await payload.find({
          collection,
          where: { [field]: { equals: item.id } },
          limit: 1,
          depth: 0,
          overrideAccess: true,
          req,
        });
        if (linked.totalDocs)
          throw new Error('La variante tiene ventas, inventario, movimientos o presupuestos asociados.');
      }
      await payload.delete({ collection: 'product-variants', id: item.id, overrideAccess: true, req });
    }
    for (const { id, ...fields } of updates) {
      const variant = variants.get(id);
      if (!variant) throw new Error('Variante no encontrada');
      await writeLockedVariant(payload, variant, fields, ownerId, transactionID);
    }
    for (const addition of additions) {
      await createVariantWithQuota({ ...addition, code: addition.code ?? '' }, ownerId, {
        ...dependencies,
        createVariant: (args) => payload.create(args),
      });
    }
    const { name, description, brand, category, quality, image } = product;
    const data = {
      ...(name !== undefined && { name }),
      ...(description !== undefined && { description }),
      ...(brand !== undefined && { brand }),
      ...(category !== undefined && { category }),
      ...(quality !== undefined && { quality }),
      ...(image !== undefined && { image }),
    };
    saved = Object.keys(data).length
      ? await payload.update({ collection: 'products', id: product.id, data, overrideAccess: true, req })
      : await payload.findByID({ collection: 'products', id: product.id, overrideAccess: true, req });
    await dependencies.commit();
  } catch (error) {
    await dependencies.rollback();
    throw error;
  }
  await publishStockRefresh(ownerId, true);
  return saved;
}

export async function deleteVariant(id: number, ownerId: number): Promise<void> {
  const payload = await getPayloadClient();

  const existingVariant = await payload.findByID({
    collection: 'product-variants',
    id,
    depth: 0,
    overrideAccess: true,
  });

  if (resolveId(existingVariant.owner) !== ownerId) {
    throw new Error('Variante no encontrada');
  }

  const { totalDocs } = await payload.find({
    collection: 'sales',
    where: { 'items.variant': { equals: id } },
    limit: 1,
    overrideAccess: true,
  });

  if (totalDocs > 0) {
    throw new Error('No se puede eliminar la variante porque tiene ventas asociadas.');
  }

  await payload.delete({
    collection: 'product-variants',
    id,
    overrideAccess: true,
  });

  const variantOwnerId = resolveId(existingVariant.owner) ?? 0;
  try {
    revalidateTag(cacheTags.products(variantOwnerId));
    revalidateTag(cacheTags.saleOptions(variantOwnerId));
  } catch {}
}

export async function getAllVariants(
  ownerId: number,
  options?: {
    limit?: number;
    page?: number;
  },
): Promise<{
  docs: ProductVariant[];
  totalDocs: number;
  totalPages: number;
  page: number;
}> {
  const payload = await getPayloadClient();

  const where: Where = {
    owner: { equals: ownerId },
  };

  const result = await payload.find({
    collection: 'product-variants',
    where,
    limit: options?.limit || 10,
    page: options?.page || 1,
    sort: 'product',
    depth: 2,
    overrideAccess: true,
  });

  const variants = result.docs;

  return {
    docs: variants,
    totalDocs: result.totalDocs,
    totalPages: result.totalPages,
    page: result.page!,
  };
}

export interface VariantFilters {
  search?: string;
  brand?: number;
  category?: number;
  quality?: number;
  presentation?: number;
}

async function _getVariantsWithProducts(
  ownerId: number,
  filters?: VariantFilters,
  options?: {
    limit?: number;
    page?: number;
    sort?: string;
  },
): Promise<{
  docs: PopulatedProductVariant[];
  totalDocs: number;
  totalPages: number;
  page: number;
}> {
  const payload = await getPayloadClient();

  const where: Where = {
    owner: { equals: ownerId },
  };

  let productIds: number[] | undefined;
  if (filters?.brand || filters?.category || filters?.quality || filters?.search) {
    const productWhere: Where = {
      owner: { equals: ownerId },
    };

    if (filters.brand) {
      productWhere.brand = { equals: filters.brand };
    }
    if (filters.category) {
      productWhere.category = { equals: filters.category };
    }
    if (filters.quality) {
      productWhere.quality = { equals: filters.quality };
    }
    if (filters.search) {
      productWhere.or = [{ name: { contains: filters.search } }, { description: { contains: filters.search } }];
    }

    const productsResult = await payload.find({
      collection: 'products',
      where: productWhere,
      limit: 1000,
      select: { createdAt: true },
      overrideAccess: true,
    });

    productIds = productsResult.docs.map((p) => p.id);

    if (productIds.length === 0) {
      return {
        docs: [],
        totalDocs: 0,
        totalPages: 0,
        page: options?.page || 1,
      };
    }

    where.product = { in: productIds };
  }

  if (filters?.presentation) {
    where.presentation = { equals: filters.presentation };
  }

  const result = await payload.find({
    collection: 'product-variants',
    where,
    limit: options?.limit || 10,
    page: options?.page || 1,
    sort: options?.sort || 'product',
    depth: 2,
    overrideAccess: true,
    select: {
      id: true,
      code: true,
      stock: true,
      costPrice: true,
      profitMargin: true,
      minimumStock: true,
      product: {
        select: {
          id: true,
          name: true,
          brand: { select: { id: true, name: true } },
          category: { select: { id: true, name: true } },
          quality: { select: { id: true, name: true } },
          image: { select: { id: true, url: true } },
        },
      } as unknown as true,
      presentation: { select: { id: true, label: true } } as unknown as true,
    },
  });

  return {
    docs: result.docs as PopulatedProductVariant[],
    totalDocs: result.totalDocs,
    totalPages: result.totalPages,
    page: result.page!,
  };
}

export async function getVariantsWithProducts(
  ownerId: number,
  filters?: VariantFilters,
  options?: {
    limit?: number;
    page?: number;
    sort?: string;
  },
  forceRefresh = false,
): Promise<{
  docs: PopulatedProductVariant[];
  totalDocs: number;
  totalPages: number;
  page: number;
}> {
  if (forceRefresh) return _getVariantsWithProducts(ownerId, filters, options);
  return unstable_cache(
    async () => _getVariantsWithProducts(ownerId, filters, options),
    ['variants-with-products', String(ownerId), JSON.stringify(filters), JSON.stringify(options)],
    { revalidate: 60 * 2, tags: [cacheTags.products(ownerId)] },
  )();
}

export interface ProductQuotaDependencies {
  transactionID: string | number;
  lock: LockDependencies;
  lockContext: LockContext;
  count: CountDependencies;
  countContext: CountContext;
  findUserById(args: unknown): Promise<User>;
  findSnapshot(args: unknown): Promise<{ docs: TenantEntitlementSnapshot[] }>;
  createProduct(args: unknown): Promise<Product>;
  emitMutation(args: {
    collection: 'entitlement-outbox';
    data: Record<string, unknown>;
    overrideAccess: true;
    context: { entitlementMutation: true };
    req: { transactionID: string | number };
  }): Promise<unknown>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export async function createProductWithQuota(
  data: CreateProductData,
  ownerId: number,
  dependencies?: ProductQuotaDependencies,
): Promise<Product> {
  if (dependencies) {
    return runCreateProductWithQuota(data, ownerId, dependencies);
  }

  const deps = await defaultProductQuotaDependencies(ownerId, await getPayloadClient());
  try {
    const product = await runCreateProductWithQuota(data, ownerId, deps);
    await deps.commit();
    return product;
  } catch (error) {
    await deps.rollback();
    throw error;
  }
}

async function runCreateProductWithQuota(
  data: CreateProductData,
  ownerId: number,
  dependencies: ProductQuotaDependencies,
): Promise<Product> {
  const mutationNonce = await acquireTenantLock(dependencies.lock, dependencies.lockContext);

  const snapshot = await resolveTenantSnapshot(dependencies, ownerId);
  const quotas = snapshot ? snapshotQuotas(snapshot) : null;
  const maxProducts = quotas?.maxProducts ?? 0;

  if (maxProducts > 0) {
    const count = await countProducts(dependencies.count, dependencies.countContext);
    if (count >= maxProducts) {
      throw new Error('Límite de productos alcanzado');
    }
  }

  const product = await dependencies.createProduct({
    collection: 'products',
    data: { ...data, owner: ownerId },
    overrideAccess: true,
    req: { transactionID: dependencies.transactionID },
  });

  await dependencies.emitMutation({
    collection: 'entitlement-outbox',
    data: {
      idempotencyKey: `mutation:${ownerId}:${mutationNonce}`,
      kind: 'entitlement.mutation',
      aggregate: `tenant:${ownerId}`,
      payload: { tenantId: ownerId, nonce: mutationNonce },
      state: 'sent',
      attempts: 0,
      availableAt: dependencies.countContext.now,
    },
    overrideAccess: true,
    context: { entitlementMutation: true },
    req: { transactionID: dependencies.transactionID },
  });

  return product;
}

async function resolveTenantSnapshot(
  dependencies: ProductQuotaDependencies,
  tenantId: number,
): Promise<TenantEntitlementSnapshot | null> {
  const user = await dependencies.findUserById({
    collection: 'users',
    id: tenantId,
    overrideAccess: true,
    req: { transactionID: dependencies.transactionID },
  });
  const snapshotId =
    typeof user.activeEntitlementSnapshot === 'number'
      ? user.activeEntitlementSnapshot
      : (user.activeEntitlementSnapshot?.id ?? null);
  if (snapshotId === null) return null;

  const result = await dependencies.findSnapshot({
    collection: 'tenant-entitlement-snapshots',
    where: {
      and: [{ tenant: { equals: tenantId } }, { id: { equals: snapshotId } }],
    },
    depth: 1,
    limit: 1,
    overrideAccess: true,
    req: { transactionID: dependencies.transactionID },
  });
  return result.docs[0] ?? null;
}

async function defaultProductQuotaDependencies(
  ownerId: number,
  payload: Awaited<ReturnType<typeof getPayloadClient>>,
): Promise<ProductQuotaDependencies> {
  const { defaultLockDependencies } = await import('@/lib/entitlements/locks');
  const lock = await defaultLockDependencies();
  const transactionID = await payload.db.beginTransaction();
  if (!transactionID) {
    throw new Error('No se pudo iniciar la transacción de base de datos');
  }

  return {
    transactionID,
    lock,
    lockContext: { transactionID, tenantId: ownerId },
    count: {
      findUsers: async (args) =>
        payload.find(args as never) as unknown as {
          docs: unknown[];
          totalDocs: number;
        },
      findInvitations: async (args) =>
        payload.find(args as never) as unknown as {
          docs: unknown[];
          totalDocs: number;
        },
      findProducts: async (args) =>
        payload.find(args as never) as unknown as {
          docs: unknown[];
          totalDocs: number;
        },
      findVariants: async (args) =>
        payload.find(args as never) as unknown as {
          docs: unknown[];
          totalDocs: number;
        },
    },
    countContext: {
      transactionID,
      tenantId: ownerId,
      now: new Date().toISOString(),
    },
    findUserById: async (args) => payload.findByID(args as never) as unknown as Promise<User>,
    findSnapshot: async (args) =>
      payload.find(args as never) as unknown as Promise<{
        docs: TenantEntitlementSnapshot[];
      }>,
    createProduct: async (args) => payload.create(args as never) as unknown as Promise<Product>,
    emitMutation: async (args) => payload.create(args as never) as unknown,
    commit: async () => {
      await payload.db.commitTransaction(transactionID);
    },
    rollback: async () => {
      await payload.db.rollbackTransaction(transactionID);
    },
  };
}
