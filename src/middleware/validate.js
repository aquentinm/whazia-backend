const { HttpError } = require('../lib/http-error');

// Valide req.body (ou req.query) avec un schéma zod et remplace par la valeur parsée.
const validate = (schema, source = 'body') => (req, _res, next) => {
  const result = schema.safeParse(req[source] ?? {});
  if (!result.success) {
    throw new HttpError(400, 'Données invalides', result.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    })));
  }
  if (source === 'query') req.validQuery = result.data;
  else req[source] = result.data;
  next();
};

module.exports = { validate };
