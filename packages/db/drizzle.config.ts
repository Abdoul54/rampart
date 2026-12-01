import { defineConfig } from "drizzle-kit";

// Only used by `drizzle-kit generate` / `check`. The API applies migrations
// itself on startup (see src/migrate.ts), so no credentials are needed here.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  strict: true,
  verbose: true,
});
