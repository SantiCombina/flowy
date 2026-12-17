import { zodResolver } from '@hookform/resolvers/zod';
import { useAction } from 'next-safe-action/hooks';
import { useState, useEffect, useCallback, useRef } from 'react';
import { useForm, useFieldArray } from 'react-hook-form';
import { toast } from 'sonner';

import { useInvalidateQueries } from '@/hooks/use-invalidate-queries';
import { useServerActionQuery } from '@/hooks/use-server-action-query';
import { convertToWebP } from '@/lib/image-utils';
import { queryKeys } from '@/lib/query-keys';
import { stockEdit, findStockConflicts, type StockConflict } from '@/lib/stock-balances';
import type { ProductVariant } from '@/payload-types';
import type { ProductEditValues } from '@/schemas/products/product-edit-schema';
import { productSchema, type ProductFormData } from '@/schemas/products/product-schema';

import {
  createProductAction,
  saveProductEditAction,
  createVariantAction,
  getProductByIdAction,
} from '../../../actions';
import { deleteMediaAction } from '../../../media-actions';

interface PayloadMediaResponse {
  doc: { id: number; url?: string | null };
  errors?: Array<{ message: string }>;
}

interface UseProductFormProps {
  productId?: number;
  isOpen: boolean;
  onSuccess: () => void;
  onClose: () => void;
}

const EMPTY_PRODUCT_FORM_VALUES: ProductFormData = {
  name: '',
  description: '',
  brandId: '',
  categoryId: '',
  qualityId: '',
  variants: [
    {
      presentationId: '',
      code: '',
      stock: 0,
      minimumStock: 0,
      costPrice: 0,
      profitMargin: 0,
    },
  ],
};

async function uploadImage(file: File, altText: string): Promise<number> {
  const webpFile = await convertToWebP(file);
  const formData = new FormData();
  formData.append('file', webpFile);
  formData.append('_payload', JSON.stringify({ alt: altText }));

  const response = await fetch('/api/media', {
    method: 'POST',
    body: formData,
  });
  const data = (await response.json()) as PayloadMediaResponse;

  if (!response.ok) {
    throw new Error(data.errors?.[0]?.message ?? 'Error al subir la imagen');
  }
  return data.doc.id;
}

export function useProductForm({ productId, isOpen, onSuccess, onClose }: UseProductFormProps) {
  const isEditing = !!productId;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { invalidateQueries } = useInvalidateQueries();
  const [conflicts, setConflicts] = useState<StockConflict[]>([]);
  const originalFields = useRef<ProductFormData | null>(null);
  const uploaded = useRef<{ file: File; id: number } | null>(null);
  const original = useRef<Map<number, number> | null>(null);
  const { executeAsync: getProductById, isExecuting: getProductByIdPending } = useAction(getProductByIdAction);
  const { executeAsync: createProduct, isExecuting: createProductPending } = useAction(createProductAction);
  const { executeAsync: saveEdit, isExecuting: savingEdit } = useAction(saveProductEditAction);
  const { executeAsync: createVariant, isExecuting: createVariantPending } = useAction(createVariantAction);
  const { executeAsync: deleteMedia, isExecuting: deleteMediaPending } = useAction(deleteMediaAction);
  const { data, isLoading, isFetching, isError, refetch } = useServerActionQuery({
    queryKey: queryKeys.products.detail(productId),
    queryFn: async () => (await getProductById({ id: productId! })) ?? {},
    enabled: isEditing && !!productId && isOpen,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  });
  const [variantsToDelete, setVariantsToDelete] = useState<number[]>([]);
  const [currentImageId, setCurrentImageId] = useState<number | undefined>(undefined);
  const [currentImageUrl, setCurrentImageUrl] = useState<string | undefined>(undefined);
  const [previousImageId, setPreviousImageId] = useState<number | undefined>(undefined);
  const [pendingImageFile, setPendingImageFile] = useState<File | undefined>(undefined);

  const form = useForm<ProductFormData>({
    resolver: zodResolver(productSchema),
    mode: 'onBlur',
    reValidateMode: 'onChange',
    defaultValues: EMPTY_PRODUCT_FORM_VALUES,
  });

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'variants',
  });

  const loadImageFromProduct = useCallback((product: { image?: unknown; id?: number }) => {
    if (typeof product.image === 'object' && product.image) {
      const img = product.image as { id: number; url?: string | null };
      setCurrentImageId(img.id);
      setCurrentImageUrl(img.url ?? undefined);
      setPreviousImageId(img.id);
    } else if (typeof product.image === 'number') {
      setCurrentImageId(product.image);
      setPreviousImageId(product.image);
    }
  }, []);

  useEffect(() => {
    if (!isOpen || !isEditing || !productId || !data?.success || isFetching || isError || original.current) return;
    original.current = new Map(data.variants.map((variant) => [variant.id, variant.stock]));

    queueMicrotask(() => {
      const product = data.product;
      const variants = data.variants || [];

      form.reset({
        name: product.name,
        description: product.description || '',
        brandId: typeof product.brand === 'object' && product.brand ? product.brand.id.toString() : '',
        categoryId: typeof product.category === 'object' && product.category ? product.category.id.toString() : '',
        qualityId: typeof product.quality === 'object' && product.quality ? product.quality.id.toString() : '',
        variants: variants.map((v: ProductVariant) => ({
          id: v.id,
          presentationId: typeof v.presentation === 'object' && v.presentation ? v.presentation.id.toString() : '',
          code: v.code || '',
          stock: v.stock || 0,
          minimumStock: v.minimumStock ?? 0,
          costPrice: v.costPrice || 0,
          profitMargin: v.profitMargin ?? 0,
        })),
      });

      originalFields.current = structuredClone(form.getValues());
      loadImageFromProduct(product);
    });
  }, [isOpen, isEditing, productId, data, isFetching, isError, form, loadImageFromProduct]);

  const handleClose = () => {
    original.current = null;
    originalFields.current = null;
    uploaded.current = null;
    setConflicts([]);
    form.reset(EMPTY_PRODUCT_FORM_VALUES);
    setVariantsToDelete([]);
    setCurrentImageId(undefined);
    setCurrentImageUrl(undefined);
    setPreviousImageId(undefined);
    setPendingImageFile(undefined);
    onClose();
  };

  const handleRemoveVariant = (index: number) => {
    const id = form.getValues('variants')[index]?.id;
    if (id) setVariantsToDelete((prev) => [...prev, id]);
    remove(index);
  };

  const handleAddVariant = () => {
    append({
      presentationId: '',
      code: '',
      stock: 0,
      minimumStock: 0,
      costPrice: 0,
      profitMargin: 0,
    });
  };

  const handleFileSelect = (file: File | undefined) => {
    setPendingImageFile(file);
    if (!file) {
      setCurrentImageId(undefined);
      setCurrentImageUrl(undefined);
    }
  };

  const confirmBalances = () => {
    const baseline = original.current;
    if (!baseline) return;
    const variants = form.getValues('variants');
    for (const conflict of conflicts) {
      const index = variants.findIndex((item) => item.id === conflict.id);
      if (index >= 0 && variants[index].stock === conflict.previous) {
        form.setValue(`variants.${index}.stock`, conflict.current);
      }
      baseline.set(conflict.id, conflict.current);
    }
    setConflicts([]);
  };

  const onSubmit = async (data: ProductFormData) => {
    if (conflicts.length) return;
    setIsSubmitting(true);
    try {
      let resolvedImageId = currentImageId;

      if (pendingImageFile) {
        const altText = data.name.trim() || 'imagen-producto';
        if (uploaded.current?.file !== pendingImageFile) {
          uploaded.current = { file: pendingImageFile, id: await uploadImage(pendingImageFile, altText) };
        }
        resolvedImageId = uploaded.current.id;
      }

      if (isEditing && productId) {
        const baseline = original.current;
        const initial = originalFields.current;
        if (!baseline || !initial) throw new Error('No se pudo cargar el producto. Volvé a abrirlo.');
        const initialVariants = new Map(initial.variants.map((item) => [item.id, item]));
        const updates: ProductEditValues['updates'] = [];
        const additions: ProductEditValues['additions'] = [];
        for (const variant of data.variants) {
          const values = {
            code: variant.code || '',
            ...(variant.presentationId && { presentation: parseInt(variant.presentationId, 10) }),
            minimumStock: variant.minimumStock,
            costPrice: variant.costPrice,
            profitMargin: variant.profitMargin,
          };
          if (variant.id) {
            const before = initialVariants.get(variant.id);
            if (!before) throw new Error('No se encontró la variante original.');
            updates.push({
              id: variant.id,
              ...(before.code !== variant.code && { code: values.code }),
              ...(before.presentationId !== variant.presentationId && { presentation: values.presentation ?? null }),
              ...(before.minimumStock !== variant.minimumStock && { minimumStock: values.minimumStock }),
              ...(before.costPrice !== variant.costPrice && { costPrice: values.costPrice }),
              ...(before.profitMargin !== variant.profitMargin && { profitMargin: values.profitMargin }),
              ...stockEdit(baseline, variant.id, variant.stock),
            });
          } else {
            additions.push({ ...values, product: productId, stock: variant.stock });
          }
        }

        const deletions = variantsToDelete.map((id) => {
          const expectedStock = baseline.get(id);
          if (expectedStock === undefined) throw new Error('No se encontró el saldo de la variante eliminada.');
          return { id, expectedStock };
        });
        const result = await saveEdit({
          product: {
            id: productId,
            ...(initial.name.trim() !== data.name && { name: data.name }),
            ...(initial.description?.trim() !== data.description && { description: data.description }),
            ...(initial.brandId !== data.brandId && { brand: data.brandId ? Number(data.brandId) : null }),
            ...(initial.categoryId !== data.categoryId && {
              category: data.categoryId ? Number(data.categoryId) : null,
            }),
            ...(initial.qualityId !== data.qualityId && { quality: data.qualityId ? Number(data.qualityId) : null }),
            ...(previousImageId !== resolvedImageId && { image: resolvedImageId ?? null }),
          },
          updates,
          additions,
          deletions,
        });
        if (result?.serverError) {
          invalidateQueries([['stockBalances']]);
          toast.error(result.serverError);
          const fresh = await refetch();
          if (fresh.isSuccess && fresh.data?.success) {
            setConflicts(findStockConflicts(baseline, updates, deletions, fresh.data.variants));
          }
          return;
        }
        if (!result?.data?.success) {
          toast.error('No se pudo actualizar el producto. Revisá las variantes.');
          return;
        }
        if (previousImageId !== undefined && previousImageId !== resolvedImageId) {
          const deletion = await deleteMedia({ id: previousImageId }).catch(() => undefined);
          if (deletion?.serverError || !deletion?.data?.success)
            toast.warning('No se pudo eliminar la imagen anterior.');
        }
        toast.success('Producto actualizado exitosamente');
      } else {
        const productResult = await createProduct({
          name: data.name,
          description: data.description,
          brand: data.brandId ? parseInt(data.brandId) : undefined,
          category: data.categoryId ? parseInt(data.categoryId) : undefined,
          quality: data.qualityId ? parseInt(data.qualityId) : undefined,
          image: resolvedImageId,
        });

        if (productResult?.serverError) {
          toast.error(productResult.serverError);
          return;
        }

        if (!productResult?.data?.success) {
          toast.error('Error al crear el producto');
          return;
        }

        const newProductId = productResult.data.product.id;

        for (const variant of data.variants) {
          const createResult = await createVariant({
            code: variant.code || '',
            product: newProductId,
            ...(variant.presentationId && {
              presentation: parseInt(variant.presentationId),
            }),
            stock: variant.stock,
            minimumStock: variant.minimumStock,
            costPrice: variant.costPrice,
            profitMargin: variant.profitMargin,
          });
          if (createResult?.serverError) {
            toast.error(`Error al crear variante: ${createResult.serverError}`);
            return;
          }
        }

        toast.success('Producto creado exitosamente');
      }

      invalidateQueries([['products', 'detail']]);
      handleClose();
      onSuccess();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Error al guardar el producto');
    } finally {
      setIsSubmitting(false);
    }
  };

  return {
    form,
    isEditing,
    conflicts,
    confirmBalances,
    isSubmitting: isSubmitting || createProductPending || savingEdit || createVariantPending || deleteMediaPending,
    isLoading: isLoading || (isEditing && !data && getProductByIdPending),
    loadFailed: isError && !data,
    errors: form.formState.errors,
    fields,
    handleAddVariant,
    handleRemoveVariant,
    handleClose,
    pendingImageFile,
    currentImageUrl,
    handleFileSelect,
    onSubmit,
  };
}
