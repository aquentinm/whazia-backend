const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const db = require('../db/pool');
const { validate } = require('../middleware/validate');
const { signToken, requireAuth } = require('../middleware/auth');
const { HttpError } = require('../lib/http-error');
const { ensureSubscription } = require('../services/billing');

const router = express.Router();

const registerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
  sector: z.string().trim().max(80).optional(),
});

const publicMerchant = 'id, name, email, sector, created_at';

router.post('/register', validate(registerSchema), async (req, res) => {
  const { name, email, password, sector } = req.body;
  const hash = await bcrypt.hash(password, 12);
  const merchant = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO merchants (name, email, password_hash, sector) VALUES ($1,$2,$3,$4)
       ON CONFLICT (email) DO NOTHING RETURNING ${publicMerchant}`,
      [name, email, hash, sector ?? null],
    );
    if (!rows[0]) throw new HttpError(409, 'Un compte existe déjà avec cet email');
    await client.query('INSERT INTO agents (merchant_id) VALUES ($1)', [rows[0].id]);
    await ensureSubscription(rows[0].id, client);
    return rows[0];
  });
  res.status(201).json({ token: signToken(merchant.id), merchant });
});

const loginSchema = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(1),
});

router.post('/login', validate(loginSchema), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM merchants WHERE email = $1', [req.body.email]);
  const m = rows[0];
  if (!m || !(await bcrypt.compare(req.body.password, m.password_hash))) {
    throw new HttpError(401, 'Email ou mot de passe incorrect');
  }
  res.json({
    token: signToken(m.id),
    merchant: { id: m.id, name: m.name, email: m.email, sector: m.sector, created_at: m.created_at },
  });
});

router.get('/me', requireAuth, async (req, res) => {
  const { rows } = await db.query(`SELECT ${publicMerchant} FROM merchants WHERE id = $1`, [req.merchantId]);
  if (!rows[0]) throw new HttpError(404, 'Compte introuvable');
  res.json(rows[0]);
});

module.exports = router;
