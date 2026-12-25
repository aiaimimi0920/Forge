import { adapters } from './worker.mjs';
const { runApplication } = await import(process.env.SBA_SDK);
await runApplication(adapters());
