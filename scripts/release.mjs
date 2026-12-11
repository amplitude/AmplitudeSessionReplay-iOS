import { parseArgs } from "node:util";
import release, { getLogger, resolveConfig, resolveEnvCi } from "@semantic-release/core";

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
const { env, stdout, stderr } = process;
const cwd = process.cwd();
const envCi = resolveEnvCi({ env, cwd });
const context = { cwd, env, envCi, stdout, stderr };
context.logger = getLogger(context);

if (envCi.isCi && envCi.isPr) {
  context.logger.log("Skipping release for a pull request build.");
  process.exit(0);
}

const dryRun = values["dry-run"] || !envCi.isCi;
const { options, plugins } = await resolveConfig(context, { dryRun }, { buildPlugins: true });
await release({ context: { ...context, options }, plugins });
