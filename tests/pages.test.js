const request = require('supertest');
const { app, db } = require('./helpers');

afterAll(() => db.pool.end());

test("la page d'accueil sert l'espace marchand", async () => {
  const res = await request(app).get('/');
  expect(res.status).toBe(200);
  expect(res.text).toContain('Espace marchand');
  expect((await request(app).get('/app.js')).status).toBe(200);
});

test('la politique de confidentialité est publique', async () => {
  const res = await request(app).get('/privacy');
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toMatch(/html/);
  expect(res.text).toContain('Politique de confidentialité');
  expect(res.text).toContain('id="suppression"');
});
