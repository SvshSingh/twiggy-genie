import { createApp } from './app.js';
import { config } from './config.js';
import { openDb } from './db.js';
import { startSimulator } from './orders.js';

const db = await openDb();
const stopSimulator = startSimulator(db);
const server = createApp(db).listen(config.port, () => {
  console.log(`Twiggy on http://localhost:${config.port}  (MCP at /mcp)`);
  if (!config.databaseUrl) console.log(`DATABASE_URL not set: using embedded Postgres in ${config.pgliteDir}`);
  if (!config.llm.apiKey || !config.llm.model) console.log('LLM_API_KEY or LLM_MODEL not set: everything works except Genie chat');
});
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => {
  stopSimulator();
  server.closeAllConnections();
  server.close(() => void db.close().finally(() => process.exit(0)));
});
