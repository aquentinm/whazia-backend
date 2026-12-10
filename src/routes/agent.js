const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');

const router = express.Router();

router.get('/', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM agents WHERE merchant_id = $1', [req.merchantId]);
  res.json(rows[0]);
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  enabled: z.boolean(),
  language: z.string().trim().min(2).max(20),
  tone: z.string().trim().max(200),
  instructions: z.string().max(8000),
  escalation_keywords: z.array(z.string().trim().min(1).max(60)).max(50),
  handoff_message: z.string().trim().min(1).max(500),
}).partial().strict();

router.patch('/', validate(updateSchema), async (req, res) => {
  const fields = Object.keys(req.body);
  if (fields.length === 0) {
    const { rows } = await db.query('SELECT * FROM agents WHERE merchant_id = $1', [req.merchantId]);
    return res.json(rows[0]);
  }
  const sets = fields.map((f, i) => `${f} = $${i + 2}`).join(', ');
  const { rows } = await db.query(
    `UPDATE agents SET ${sets}, updated_at = now() WHERE merchant_id = $1 RETURNING *`,
    [req.merchantId, ...fields.map((f) => req.body[f])],
  );
  return res.json(rows[0]);
});

module.exports = router;
