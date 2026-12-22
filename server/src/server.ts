import { config } from './config.js';
import { ctx } from './ctx.js';
import { loadPartyNames, trackPartyNames } from './domains/records.js';
import { openStore, SQLITE_FILE } from './store/index.js';
import { bootNode } from './node.js';
import { runMigrations } from './migrate.js';
import { buildApp } from './app.js';
import { scheduleBackups } from './backups.js';
import { loadPauseState } from './billing.js';
import { announceAddress } from './routes/node.js';
import { startOutbox } from './messages.js';
import { startFileSweeper } from './files.js';

async function main() {
  const say = (m: string) => console.log(`[little-dipper] ${m}`);
  ctx.store = trackPartyNames(await openStore(config, say));
  await loadPartyNames();
  say(`Store: SQLite (${config.dataDir}/${SQLITE_FILE})`);
  const { moved } = await bootNode(say);
  await runMigrations(say);

  await loadPauseState(say);
  const app = await buildApp();
  await app.listen({ port: config.port, host: config.host });
  say(`Answering at ${config.hostUrl}`);
  scheduleBackups(say);
  startOutbox();
  startFileSweeper();

  if (moved) {
    // The host address changed between boots: tell every connection.
    announceAddress(say).then((r) => r.notified.length && say(`Address change sent to ${r.notified.join(', ')}`)).catch(() => {});
  }

  const stop = async () => {
    await app.close();
    await ctx.store.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
