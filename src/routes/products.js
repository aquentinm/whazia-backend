const { z } = require('zod');
const { crudRouter } = require('./crud');

module.exports = crudRouter({
  table: 'products',
  orderBy: 'name ASC',
  createSchema: z.object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(2000).optional(),
    price: z.number().nonnegative().optional(),
    currency: z.string().trim().length(3).toUpperCase().optional(),
    in_stock: z.boolean().optional(),
  }).strict(),
});
