try { process.loadEnvFile('.env'); } catch { /* no .env file: use the real environment */ }

const num = (k: string, d: number) => { const n = Number(process.env[k]); return process.env[k] && Number.isFinite(n) ? n : d; };

export const config = {
  port: num('PORT', 8080),
  production: process.env.NODE_ENV === 'production',
  databaseUrl: process.env.DATABASE_URL ?? '',
  /** Embedded Postgres folder used when DATABASE_URL is empty. */
  pgliteDir: process.env.PGLITE_DIR ?? '.pglite',
  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',
  simStepSeconds: num('SIM_STEP_SECONDS', 15),
  confirmationTtlSeconds: num('CONFIRMATION_TTL_SECONDS', 600),
  highValueLimit: 2000,
  llm: {
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? '',
    /** USD per million tokens; used only to report cost. Zero means "not configured". */
    inputPrice: num('LLM_INPUT_USD_PER_M', 0),
    outputPrice: num('LLM_OUTPUT_USD_PER_M', 0),
  },
};
