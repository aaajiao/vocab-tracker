import { handleRequest } from '../server/api.js';
import { normalizeApiRequest } from '../server/routing.js';

if (process.env.VERCEL === '1') console.info(`[runtime] node=${process.version}`);

export default { fetch: (request: Request) => handleRequest(normalizeApiRequest(request)) };
