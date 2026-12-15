// Settings for drizzle-kit, the tool that turns schema.js into migrations.
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './schema.js',
  out: './migrations',
});
