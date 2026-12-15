import { config } from './config.js';
import { app } from './server.js';
import { startScheduler } from './scheduler.js';
import { startWhatsApp } from './wa.js';

if (!config.adminPassword) console.warn('WARNING: ADMIN_PASSWORD is not set; the admin page cannot be opened.');
app.listen(config.port, '127.0.0.1', () => console.log(`listening on 127.0.0.1:${config.port} -> ${config.publicUrl}`));
startScheduler();
startWhatsApp().catch(e => console.error('whatsapp start failed', e));
process.on('unhandledRejection', e => console.error('unhandled', e));
