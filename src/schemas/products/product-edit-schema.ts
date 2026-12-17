import { z } from 'zod';

import {
  createVariantActionSchema,
  updateProductActionSchema,
  updateVariantActionSchema,
} from './product-actions-schema';

const variantListErrors = {
  required_error: 'Se requiere la lista de variantes.',
  invalid_type_error: 'La lista de variantes es inválida.',
};

export const productEditSchema = z
  .object({
    product: updateProductActionSchema.extend({
      brand: updateProductActionSchema.shape.brand.nullable(),
      category: updateProductActionSchema.shape.category.nullable(),
      quality: updateProductActionSchema.shape.quality.nullable(),
      image: updateProductActionSchema.shape.image.nullable(),
    }),
    updates: z.array(updateVariantActionSchema, variantListErrors),
    additions: z.array(createVariantActionSchema, variantListErrors),
    deletions: z.array(
      z.object({
        id: z
          .number({
            required_error: 'El ID de la variante es requerido.',
            invalid_type_error: 'El ID de la variante debe ser un número.',
          })
          .int('El ID debe ser entero.')
          .positive('El ID debe ser positivo.'),
        expectedStock: z
          .number({
            required_error: 'Se requiere el saldo original.',
            invalid_type_error: 'El saldo original debe ser un número.',
          })
          .finite(),
      }),
      variantListErrors,
    ),
  })
  .superRefine(({ product, updates, additions, deletions }, ctx) => {
    const ids = [...updates.map((item) => item.id), ...deletions.map((item) => item.id)];
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['updates'], message: 'Hay variantes repetidas.' });
    }
    if (additions.some((item) => item.product !== product.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['additions'],
        message: 'La variante no corresponde a este producto.',
      });
    }
    if (!updates.length && !additions.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['updates'],
        message: 'El producto debe tener al menos una variante.',
      });
    }
  });

export type ProductEditValues = z.infer<typeof productEditSchema>;
