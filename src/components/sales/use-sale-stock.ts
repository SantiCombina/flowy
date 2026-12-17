'use client';

import { useQuery } from '@tanstack/react-query';
import { useAction } from 'next-safe-action/hooks';
import { useMemo } from 'react';

import { useUser } from '@/components/providers/user-provider';
import { useStockBalances } from '@/hooks/use-stock-balances';
import { queryKeys } from '@/lib/query-keys';
import { mergeSaleBalances } from '@/lib/stock-balances';

import { getOwnerSaleOptionsAction, getSaleOptionsForOwnerAction, getSellerSaleOptionsAction } from './actions';

export function useSaleStock(isOpen: boolean, saleSellerId?: number) {
  const user = useUser();
  const sellerId = user.role === 'owner' ? (saleSellerId ?? user.id) : user.id;
  const { executeAsync: getOwnerOptions, isExecuting: loadingOwner } = useAction(getOwnerSaleOptionsAction);
  const { executeAsync: getSellerOptions, isExecuting: loadingSeller } = useAction(getSellerSaleOptionsAction);
  const { executeAsync: getSelectedOptions, isExecuting: loadingSelected } = useAction(getSaleOptionsForOwnerAction);

  const options = useQuery({
    queryKey: queryKeys.sales.options(user.ownerId ?? user.id, sellerId, user.id),
    queryFn: async () => {
      const result =
        user.role === 'seller'
          ? await getSellerOptions({ forceRefresh: true })
          : sellerId === user.id
            ? await getOwnerOptions({ forceRefresh: true })
            : await getSelectedOptions({ sellerId });
      if (result?.serverError) throw new Error(result.serverError);
      if (!result?.data?.success) throw new Error('No se pudieron cargar los productos.');
      return result.data;
    },
    enabled: isOpen,
    staleTime: 60_000,
  });

  const stock = useStockBalances(
    isOpen && !!options.data,
    sellerId,
    options.data?.variants.map((v) => v.variantId) ?? [],
    options.refetch,
  );
  const variants = useMemo(
    () => mergeSaleBalances(options.data?.variants ?? [], stock.balances),
    [options.data, stock.balances],
  );

  const refresh = async () => {
    const fresh = await options.refetch({ throwOnError: true });
    const balances = await stock.refetch({ throwOnError: true });
    if (!fresh.data || !balances.data) throw new Error('No se pudo recargar el stock.');
    return mergeSaleBalances(fresh.data.variants, new Map(balances.data.map((item) => [item.variantId, item])));
  };

  return {
    variants,
    clients: options.data?.clients ?? [],
    isLoadingOptions: options.isPending,
    isRefreshingStock: stock.isFetching || options.isFetching || loadingOwner || loadingSeller || loadingSelected,
    stockError: options.isError || stock.isError,
    refresh,
  };
}
