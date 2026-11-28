// Run with `pnpm --filter api db:migrate` (development) or `node dist/core/db/migrate-cli.js`
// (in the image, before the new version takes traffic).
//
// Two steps: apply pending migrations, then at each hospital, in one transaction, give built-in
// roles any default permissions they have not been offered yet (a feature added since the last
// deploy) and withdraw the open invitations whose sender could no longer send them. Both are safe
// to repeat.
import { buildApp } from '../../app.js';
import { deployRoleDefaults } from '../auth/invite-ceiling.js';
import { loadConfig } from '../config/config.js';
import { runMigrations } from './migrate.js';

try {
  const config = loadConfig();
  const applied = await runMigrations(config.DATABASE_URL);
  process.stdout.write(
    applied.length > 0 ? `Applied: ${applied.join(', ')}\n` : 'Nothing to apply.\n',
  );

  // The app is built, not started, to collect the permissions every feature declares.
  const app = await buildApp({ ...config, LOG_LEVEL: 'silent' });
  try {
    await app.ready();
    // Every run, not only when something was added: a run that stopped before this is made good.
    const { granted, withdrawn } = await deployRoleDefaults(
      app.database.pool,
      app.permissions.all(),
    );
    process.stdout.write(`Default role permissions added: ${granted}.\n`);
    process.stdout.write(`Invitations withdrawn as beyond their sender: ${withdrawn}.\n`);
  } finally {
    await app.close();
  }
} catch (error) {
  // ConfigError and MigrationError name files and rules. Neither includes connection details.
  process.stderr.write(`${error instanceof Error ? error.message : 'Migration failed.'}\n`);
  process.exit(1);
}
