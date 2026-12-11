const { z } = require('zod');
const { crudRouter } = require('./crud');

module.exports = crudRouter({
  table: 'knowledge_items',
  orderBy: 'created_at ASC',
  createSchema: z.object({
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(10000),
  }).strict(),
});
