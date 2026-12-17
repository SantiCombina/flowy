'use client';

import { useQuery } from '@tanstack/react-query';
import { useAction } from 'next-safe-action/hooks';
import { useEffect, useMemo, useRef } from 'react';

import { getStockBalancesAction } from '@/components/products/stock-actions';
import { useUser } from '@/components/providers/user-provider';
import { queryKeys } from '@/lib/query-keys';
import { catalogChanged } from '@/lib/stock-balances';

export function useStockBalances(
  enabled: boolean,
  sellerId: number,
  ids: number[],
  refreshCatalog: () => Promise<unknown>,
  prices?: number[],
) {
  const user = useUser();
  const { executeAsync, isExecuting } = useAction(getStockBalancesAction);
  const { data, dataUpdatedAt, isError, isFetching, refetch } = useQuery({
    queryKey: queryKeys.stockBalances(user.ownerId ?? user.id, sellerId, user.id),
    queryFn: async () => {
      const result = await executeAsync({ sellerId });
      if (result?.serverError) throw new Error(result.serverError);
      if (!result?.data?.success) throw new Error('No se pudo actualizar el stock.');
      return result.data.balances;
    },
    enabled,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    refetchOnReconnect: 'always',
    refetchOnMount: 'always',
    retry: 1,
  });
  const balances = useMemo(() => data && new Map(data.map((item) => [item.variantId, item])), [data]);
  const checked = useRef(0);
  useEffect(() => {
    if (!enabled || !balances || isFetching || checked.current === dataUpdatedAt) return;
    if (catalogChanged(ids, balances) || prices?.some((price, index) => balances.get(ids[index])?.price !== price)) {
      checked.current = dataUpdatedAt;
      void refreshCatalog();
    }
  }, [enabled, balances, isFetching, dataUpdatedAt, ids, prices, refreshCatalog]);
  return { balances, isError, isFetching: isExecuting || isFetching, refetch };
}
