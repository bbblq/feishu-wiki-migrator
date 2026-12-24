import { createApp } from './app';

const PORT = Number(process.env.PORT ?? 3456);
const HOST = process.env.HOST ?? '127.0.0.1';

process.on('unhandledRejection', (reason) => {
  console.error('[feishu-wiki-migrator] Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[feishu-wiki-migrator] Uncaught exception:', err);
});

const { app } = createApp();

app.listen(PORT, HOST, () => {
  console.log(`[feishu-wiki-migrator] Server listening at http://${HOST}:${PORT}`);
});
