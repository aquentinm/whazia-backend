const express = require('express');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { HttpError } = require('../lib/http-error');

// CRUD générique scopé au marchand (req.merchantId). Les noms de colonnes
// proviennent du schéma zod (jamais de l'utilisateur), donc pas d'injection.
function crudRouter({ table, createSchema, orderBy = 'created_at DESC' }) {
  const router = express.Router();
  const updateSchema = createSchema.partial().strict();

  router.get('/', async (req, res) => {
    const { rows } = await db.query(
      `SELECT * FROM ${table} WHERE merchant_id = $1 ORDER BY ${orderBy}`,
      [req.merchantId],
    );
    res.json(rows);
  });

  router.post('/', validate(createSchema), async (req, res) => {
    const fields = Object.keys(req.body);
    const cols = ['merchant_id', ...fields].join(', ');
    const params = fields.map((_, i) => `$${i + 2}`).join(', ');
    const { rows } = await db.query(
      `INSERT INTO ${table} (${cols}) VALUES ($1${fields.length ? ', ' : ''}${params}) RETURNING *`,
      [req.merchantId, ...fields.map((f) => req.body[f])],
    );
    res.status(201).json(rows[0]);
  });

  router.patch('/:id', validate(updateSchema), async (req, res) => {
    const fields = Object.keys(req.body);
    if (fields.length === 0) throw new HttpError(400, 'Aucun champ à modifier');
    const sets = fields.map((f, i) => `${f} = $${i + 3}`).join(', ');
    const { rows } = await db.query(
      `UPDATE ${table} SET ${sets}, updated_at = now()
       WHERE id = $1 AND merchant_id = $2 RETURNING *`,
      [req.params.id, req.merchantId, ...fields.map((f) => req.body[f])],
    );
    if (!rows[0]) throw new HttpError(404, 'Ressource introuvable');
    res.json(rows[0]);
  });

  router.delete('/:id', async (req, res) => {
    const { rowCount } = await db.query(
      `DELETE FROM ${table} WHERE id = $1 AND merchant_id = $2`,
      [req.params.id, req.merchantId],
    );
    if (!rowCount) throw new HttpError(404, 'Ressource introuvable');
    res.status(204).end();
  });

  return router;
}

module.exports = { crudRouter };
