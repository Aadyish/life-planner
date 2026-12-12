process.env.DATA_DIR = require('node:path').join(require('node:os').tmpdir(), 'lp-asi-test-' + Date.now());
process.env.ASI_ONE_API_KEY = 'test-key';
const assert = (condition, message) => { if (!condition) throw new Error(message); console.log('ok  ', message); };
const { think, getUser } = require('./server.js');
(async () => {
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { tool_calls: [{ function: { name: 'plan_day', arguments: JSON.stringify({ items: [
      { title: 'study', duration_minutes: 60 },
      { title: 'meeting', time: '11:00', duration_minutes: 30 },
    ] }) } }] } }] }) };
  };
  const user = getUser({ demoSession: 'asi-test', handle: 'demo:asi-test' });
  const reply = await think(user, 'Tomorrow I need to study for an hour and I have a meeting at 11');
  assert(request.url === 'https://api.asi1.ai/v1/chat/completions', 'ASI:One endpoint selected');
  assert(request.headers.authorization === 'Bearer test-key' && request.body.model === 'asi1', 'ASI:One key and model configured');
  assert(/study/.test(reply) && /meeting/.test(reply) && /11:00/.test(reply), 'ASI:One extracted tasks and deterministic scheduler placed them');
  global.fetch = originalFetch;
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
