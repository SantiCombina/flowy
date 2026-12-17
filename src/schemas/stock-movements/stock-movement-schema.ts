import { z } from 'zod';

export const registerStockMovementSchema = z
  .object({
    expectedStock: z
      .number({
        required_error: 'El stock original es requerido.',
        invalid_type_error: 'El stock original debe ser un número.',
      })
      .finite()
      .optional(),
    variantId: z
      .number({
        required_error: 'El ID de la variante es requerido.',
        invalid_type_error: 'El ID de la variante debe ser un número.',
      })
      .positive({
        message: 'ID de variante inválido.',
      }),
    type: z.enum(['entry', 'exit', 'adjustment'], {
      required_error: 'El tipo de movimiento es requerido.',
      invalid_type_error: 'El tipo de movimiento debe ser entry, exit o adjustment.',
    }),
    quantity: z
      .number({
        required_error: 'La cantidad es requerida.',
        invalid_type_error: 'La cantidad debe ser un número.',
      })
      .nonnegative({
        message: 'La cantidad no puede ser negativa.',
      }),
    reason: z
      .string({
        required_error: 'El motivo es requerido.',
        invalid_type_error: 'La razón debe ser una cadena de texto.',
      })
      .trim()
      .max(500, 'El motivo no puede superar los 500 caracteres.')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.type === 'adjustment' && data.expectedStock === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedStock'],
        message: 'Para ajustar el stock se requiere el saldo original.',
      });
    }
    if (data.type !== 'adjustment' && data.quantity === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['quantity'],
        message: 'La cantidad debe ser mayor a 0.',
      });
    }
  });

export type RegisterStockMovementValues = z.infer<typeof registerStockMovementSchema>;
