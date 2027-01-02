import { measureInputs } from '../../scripts/quality-check.mjs';

async function printCounts(configDir, measuresDir) {
  const inputs = await measureInputs([configDir], [], measuresDir);
  const contexts = Object.values(inputs.store.profiles[0].sessions).flatMap((session) => Object.values(session.contexts ?? {}));
  console.log(JSON.stringify({ deliveries: contexts.reduce((n, ctx) => n + (ctx.complianceInjected?.length ?? 0), 0),
    triggerErrors: contexts.reduce((n, ctx) => n + (ctx.triggerErrors?.length ?? 0), 0), unreadableArchives: inputs.store.unreadableArchives }));
}

const [configDir, measuresDir] = process.argv.slice(2);
if (configDir) await printCounts(configDir, measuresDir);
