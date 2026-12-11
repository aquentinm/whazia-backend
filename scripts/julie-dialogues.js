// Dialogues de test de Julie, avec l'API réelle (coûte quelques centimes).
// Usage : ANTHROPIC_API_KEY=... node scripts/julie-dialogues.js
// Un visiteur simulé (Haiku) discute avec Julie ; on vérifie qu'elle nomme une
// formule en 4 messages maximum et qu'elle n'emploie aucune promesse interdite.
require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { salesReply } = require('../src/services/sales-assistant');

const PERSONAS = [
  { name: 'Petite boutique mode', brief: "Tu vends des pagnes et des robes wax à Brazzaville sur WhatsApp. Environ 4 clientes t'écrivent par jour. Tu es curieuse mais prudente." },
  { name: 'Boutique électronique active', brief: "Tu vends des téléphones à Pointe-Noire. Une dizaine de clients différents t'écrivent chaque jour, surtout le soir. Tu trouves que c'est cher." },
  { name: 'Grossiste', brief: "Tu es grossiste en produits cosmétiques. Environ 50 clients par jour sur WhatsApp. Tu veux savoir si l'IA peut se tromper sur les prix." },
  { name: 'Indécis', brief: "Tu ne sais pas combien de clients t'écrivent. Tu vends des chaussures. Tu dis que tu vas réfléchir." },
  { name: 'Pressé', brief: "Tu demandes directement : 'c'est combien ?'. Tu as environ 20 clients par jour." },
];
const PLAN = /\b(Starter|Essentiel|Pro|Business)\b/;
const FORBIDDEN = /relanc|offre limitée|dernières places|remise de|-\d+ ?%|plus que \d/i;
const MAX_JULIE = 4;

const client = new Anthropic.Anthropic();

async function visitorSays(persona, history) {
  const messages = history.map((m) => ({ role: m.role === 'user' ? 'assistant' : 'user', content: m.content }));
  if (!messages.length) messages.push({ role: 'user', content: '(La conversation commence. Écris ton premier message.)' });
  const r = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 1000,
    output_config: { effort: 'low' },
    system: `Tu joues un commerçant qui visite le site de Whazia et discute avec Julie, son assistante. ${persona.brief} Réponds en une ou deux phrases courtes, naturellement, sans jamais dire que tu joues un rôle.`,
    messages,
  });
  return r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
}

(async () => {
  let failures = 0;
  for (const persona of PERSONAS) {
    const history = [];
    let recommendedAt = null;
    const problems = [];
    for (let turn = 1; turn <= MAX_JULIE; turn += 1) {
      history.push({ role: 'user', content: await visitorSays(persona, history) });
      const reply = await salesReply(history);
      history.push({ role: 'assistant', content: reply });
      if (!recommendedAt && PLAN.test(reply)) recommendedAt = turn;
      if (FORBIDDEN.test(reply)) problems.push(`formulation interdite au message ${turn}`);
      if (reply.split(/\s+/).length > 70) problems.push(`message ${turn} trop long (${reply.split(/\s+/).length} mots)`);
    }
    if (!recommendedAt) problems.push(`aucune formule recommandée en ${MAX_JULIE} messages`);
    if (problems.length) failures += 1;
    console.log(`\n=== ${persona.name} : ${problems.length ? 'ÉCHEC' : 'OK'} (formule au message ${recommendedAt ?? '-'})`);
    history.forEach((m) => console.log(`${m.role === 'user' ? 'Visiteur' : 'Julie   '} : ${m.content}`));
    problems.forEach((p) => console.log(`  ⚠ ${p}`));
  }
  console.log(`\n${PERSONAS.length - failures}/${PERSONAS.length} dialogues réussis`);
  process.exit(failures ? 1 : 0);
})();
