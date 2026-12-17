import { z } from 'zod';

export const saleOptionsSchema = z
  .object({
    forceRefresh: z
      .boolean({
        required_error: 'Indicá si querés recargar el stock',
        invalid_type_error: 'La opción de recarga debe ser verdadera o falsa',
      })
      .optional(),
  })
  .optional();

export type SaleOptionsValues = z.infer<typeof saleOptionsSchema>;

export const sellerSelectionSchema = z.object({
  sellerId: z
    .number({
      required_error: 'El vendedor es requerido.',
      invalid_type_error: 'El ID del vendedor debe ser un número.',
    })
    .int('El vendedor debe tener un ID entero.')
    .positive('El ID del vendedor debe ser positivo.'),
});

export type SellerSelectionValues = z.infer<typeof sellerSelectionSchema>;
