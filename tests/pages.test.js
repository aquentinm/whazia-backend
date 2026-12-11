const request = require('supertest');
const { app, db } = require('./helpers');

afterAll(() => db.pool.end());

test("la page d'accueil présente Whazia et sert l'espace marchand", async () => {
  const res = await request(app).get('/');
  expect(res.status).toBe(200);
  expect(res.text).toContain('id="landing"');
  expect(res.text).toContain('id="register-form"');
  expect(res.text).toContain('id="login-form"');
  expect(res.text).toContain('id="dash"');
  expect(res.text).toContain('id="conversations"');
  expect((await request(app).get('/app.js')).status).toBe(200);
});

test('la politique de confidentialité est publique', async () => {
  const res = await request(app).get('/privacy');
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toMatch(/html/);
  expect(res.text).toContain('Politique de confidentialité');
  expect(res.text).toContain('id="suppression"');
});
