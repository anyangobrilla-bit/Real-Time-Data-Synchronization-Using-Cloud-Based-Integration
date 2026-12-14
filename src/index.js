// Entry point: `npm start`
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile, readConfig } from './config.js';
import { createApp } from './server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
loadEnvFile(join(root, '.env'));
const config = readConfig(process.env, root);
const { server, queue } = createApp(config, { logger: { log: () => {} } });

server.listen(config.port, () => {
  console.log(`Shop:       ${config.publicUrl}/`);
  console.log(`Dashboard:  ${config.publicUrl}/dashboard.html  (API key: ${config.adminApiKey === 'dashboard-demo-key' ? 'dashboard-demo-key' : 'from ADMIN_API_KEY'})`);
  console.log(`Payments: ${config.stripe.mode}   Email: ${config.email.mode}   Sheets: ${config.sheets.mode}`);
  if (config.adminApiKey === 'dashboard-demo-key') console.warn('ADMIN_API_KEY is not set; using the demo key. Set it before deploying.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    queue.stop();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
