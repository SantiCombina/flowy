'use client';

import { useQuery } from '@tanstack/react-query';
import { DollarSign, Plus, Warehouse, X } from 'lucide-react';
import { useAction } from 'next-safe-action/hooks';
import { useState, useCallback, useMemo } from 'react';
import { toast } from 'sonner';

import type { PopulatedProductVariant } from '@/app/services/products';
import { useUser } from '@/components/providers/user-provider';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { useInvalidateQueries } from '@/hooks/use-invalidate-queries';
import { useStockBalances } from '@/hooks/use-stock-balances';
import { calculatePrice } from '@/lib/money';
import { queryKeys } from '@/lib/query-keys';
import type { Brand, Category, Presentation, Quality } from '@/payload-types';

import { getReferenceDataAction, refreshProductCatalogAction } from './actions';
import { BulkPriceSheet } from './modals/bulk-price-sheet';
import { ProductModal } from './modals/product-modal-new/index';
import { PriceListButton } from './price-list-button';
import { ProductsTable } from './products-table';

interface RefData {
  brands: Brand[];
  categories: Category[];
  qualities: Quality[];
  presentations: Presentation[];
}

interface Props {
  initialRefData: RefData;
  initialVariants: {
    docs: PopulatedProductVariant[];
    totalDocs: number;
    totalPages: number;
    page: number;
  };
  capabilities?: string[];
}

export function ProductsSection({ initialRefData, initialVariants, capabilities }: Props) {
  const user = useUser();
  const canCreateProduct =
    capabilities?.includes('catalog.manage') ?? (user?.role === 'owner' || user?.role === 'admin');
  const { invalidateQueries } = useInvalidateQueries();

  const [searchQuery, setSearchQuery] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProductId, setEditingProductId] = useState<number | undefined>();
  const [referenceData, setReferenceData] = useState<RefData>(initialRefData);

  const [selectedKeys, setSelectedKeys] = useState<Set<string | number>>(new Set());
  const [isBulkPriceOpen, setIsBulkPriceOpen] = useState(false);
  const [bulkPriceKey, setBulkPriceKey] = useState(0);

  const { executeAsync: refreshCatalog, isExecuting: refreshingCatalog } = useAction(refreshProductCatalogAction);
  const catalog = useQuery({
    queryKey: queryKeys.products.catalog(user.ownerId ?? user.id, user.id),
    queryFn: async () => {
      const result = await refreshCatalog();
      if (result?.serverError) throw new Error(result.serverError);
      if (!result?.data?.success) throw new Error('No se pudo actualizar el catálogo.');
      return result.data.docs;
    },
    initialData: initialVariants.docs,
    staleTime: Infinity,
    gcTime: 0,
  });
  const { balances, isError, refetch } = useStockBalances(
    true,
    user.id,
    catalog.data.map((v) => v.id),
    catalog.refetch,
    catalog.data.map((v) => calculatePrice(v.costPrice, v.profitMargin ?? 0)),
  );
  const variants = useMemo(
    () =>
      catalog.data.map((variant) => {
        const balance = balances?.get(variant.id);
        return balance ? { ...variant, stock: balance.warehouseStock } : variant;
      }),
    [catalog.data, balances],
  );

  const inventoryValue = useMemo(() => variants.reduce((sum, v) => sum + v.stock * v.costPrice, 0), [variants]);

  const selectedVariants = useMemo(
    () => variants.filter((v) => selectedKeys.has(`${v.id}-${v.product.id}`)),
    [variants, selectedKeys],
  );

  const handleRefreshEntities = useCallback(() => {
    void (async () => {
      const result = await getReferenceDataAction();
      if (result?.serverError) {
        toast.error(result.serverError);
        return;
      }
      if (result?.data?.success) {
        setReferenceData({
          brands: result.data.brands,
          categories: result.data.categories,
          qualities: result.data.qualities,
          presentations: result.data.presentations,
        });
      }
    })();
  }, []);

  const handleOpenCreateModal = () => {
    setEditingProductId(undefined);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (productId: number) => {
    setEditingProductId(productId);
    setIsModalOpen(true);
  };

  const handleSuccess = useCallback(() => {
    invalidateQueries([['products', 'catalog'], ['stockBalances'], ['saleOptions']]);
  }, [invalidateQueries]);

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setEditingProductId(undefined);
  };

  const handleBulkPriceSuccess = useCallback(() => {
    setSelectedKeys(new Set());
    invalidateQueries([['products', 'catalog'], ['stockBalances'], ['saleOptions']]);
  }, [invalidateQueries]);

  return (
    <div className="flex flex-1 flex-col">
      <main className="flex-1 space-y-4 px-4 pb-6 sm:px-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <SearchInput
            className="flex-1 sm:max-w-sm"
            placeholder="Buscar por nombre, código, marca..."
            value={searchQuery}
            onChange={setSearchQuery}
            name="products-search"
          />
          {canCreateProduct && variants.length > 0 && (
            <div
              className="order-3 flex h-9 w-full items-center justify-center gap-2 rounded-full bg-white px-4 shadow-sm sm:order-none sm:w-auto"
              title="Valor del inventario"
            >
              <Warehouse className="h-3.5 w-3.5 shrink-0 text-violet-500" />
              <span className="text-sm font-semibold text-foreground">$ {inventoryValue.toLocaleString('es-AR')}</span>
            </div>
          )}
          {(canCreateProduct || user?.role === 'seller') && <PriceListButton />}
          {canCreateProduct && (
            <Button onClick={handleOpenCreateModal}>
              <Plus className="h-4 w-4" />
              Nuevo producto
            </Button>
          )}
        </div>

        {(isError || catalog.isError) && (
          <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
            El stock puede estar desactualizado.
            <Button
              variant="outline"
              size="sm"
              disabled={refreshingCatalog}
              onClick={() => {
                void refetch();
                void catalog.refetch();
              }}
            >
              Reintentar
            </Button>
          </div>
        )}
        <ProductsTable
          variants={variants}
          searchQuery={searchQuery}
          onEdit={canCreateProduct ? handleOpenEditModal : undefined}
          showActions={canCreateProduct}
          selectable={canCreateProduct}
          selectedKeys={selectedKeys}
          onSelectionChange={setSelectedKeys}
        />
      </main>

      {canCreateProduct && (
        <div
          className={[
            'fixed bottom-0 left-0 right-0 z-50 border-t bg-background/95 backdrop-blur-md px-4 py-3',
            'sm:left-1/2 sm:-translate-x-1/2 sm:bottom-6 sm:right-auto sm:border sm:rounded-full sm:border-border/50 sm:px-2 sm:py-2 sm:bg-background/90 sm:shadow-2xl',
            'transition-all duration-200 ease-out',
            selectedKeys.size > 0 ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0 pointer-events-none',
          ].join(' ')}
        >
          <div className="flex items-center gap-1">
            <span className="flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground">
              {selectedKeys.size} seleccionadas
            </span>
            <div className="h-5 w-px bg-border mx-1" />
            <Button
              variant="ghost"
              size="sm"
              className="rounded-full"
              onClick={() => {
                setBulkPriceKey((k) => k + 1);
                setIsBulkPriceOpen(true);
              }}
            >
              <DollarSign className="h-4 w-4" />
              <span className="hidden sm:inline">Editar precios</span>
            </Button>
            <div className="h-5 w-px bg-border mx-1" />
            <Button
              variant="ghost"
              size="sm"
              className="rounded-full"
              onClick={() => setSelectedKeys(new Set())}
              aria-label="Deseleccionar todo"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {isModalOpen && (
        <ProductModal
          key={editingProductId ?? 'new'}
          isOpen={isModalOpen}
          onClose={handleCloseModal}
          onSuccess={handleSuccess}
          productId={editingProductId}
          brands={referenceData.brands}
          categories={referenceData.categories}
          qualities={referenceData.qualities}
          presentations={referenceData.presentations}
          onRefreshEntities={handleRefreshEntities}
        />
      )}

      <BulkPriceSheet
        key={bulkPriceKey}
        isOpen={isBulkPriceOpen}
        onClose={() => setIsBulkPriceOpen(false)}
        variants={selectedVariants}
        onSuccess={handleBulkPriceSuccess}
      />
    </div>
  );
}
