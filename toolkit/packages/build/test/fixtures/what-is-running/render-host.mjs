import { NOW, clientButton, components, empty, serialize, session } from './render-cases.mjs';

function driver(hooks, client) {
  const handlers = [], calls = [], timers = [];
  const snapshot = empty({ sessions: [session()] });
  let fail = false;
  const ui = components(client);
  const $ = { env: { get: async () => undefined }, command: { register: async value => calls.push(['command', value]) },
    process: { run: async argv => {
      if (argv.length === 6) { calls.push(['journal', JSON.parse(argv[4])]); return { exitCode: 0 }; }
      calls.push(['collect']); return { exitCode: 0, stdout: JSON.stringify(snapshot) };
    } }, clock: { every: (ms, fn) => { timers.push(fn); calls.push(['timer', ms]); return { cancel: () => calls.push(['cancel']) }; } },
    ui: { open: async pane => calls.push(['open', { ...pane, id: '<pane-id>' }]), close: async () => calls.push(['close']),
      invalidate: event => calls.push(['invalidate', event]), log: async text => calls.push(['log', text]),
      resolve: async () => fail ? { ...ui, Text: props => { if (fail) { fail = false; throw new Error('Synthetic render failure'); } return ui.Text(props); } } : ui } };
  const on = (event, matcher, hook) => handlers.push({ event, matcher: hook ? matcher : {}, hook: hook || matcher });
  const options = { now: new Date(NOW).toISOString() };
  if (client) hooks.registerWithLayout(on, options, hooks.WORKFLOW_TOOLBOX_LAYOUT, clientButton);
  else hooks.register(on, options);
  const invoke = (event, data = {}, component) => handlers.find(item => item.event === event && (!component || item.matcher.component === component)).hook($, data, async () => ({ downstream: true }));
  return { calls, timers, invoke, ui, setFail: () => { fail = true; } };
}
function buttonKeys(tree) {
  if (!tree || typeof tree !== 'object') return [];
  const own = tree.name === 'Client' ? [tree.props.key] : [];
  return [...own, ...Object.values(tree).flatMap(value => Array.isArray(value) ? value.flatMap(buttonKeys) : buttonKeys(value))];
}
async function press(d, tree, fragment) {
  const element = buttonKeys(tree).find(key => key.includes(fragment));
  if (!element) throw new Error(`Missing synthetic button ${fragment}`);
  await d.invoke('ui.message', { element, data: { pressed: true } });
}
async function hostSequence(hooks, client) {
  const d = driver(hooks, client), trees = [];
  const render = () => d.invoke('ui.render', { requestId: 'wt-what-is-running', props: { bodyColumns: 30, bodyRows: 20 } }, 'Pane');
  trees.push(await render());
  await d.invoke('session.start', { cwd: '/workspace/project' });
  trees.push(await render());
  trees.push(await d.invoke('ui.render', {}, 'PromptHint'));
  await d.invoke('command.run');
  let tree = await render(); trees.push(tree);
  if (client) {
    for (const fragment of ['detail-toggle:row:pilot:one', 'detail-toggle:stage:session:one:synthetic-card:discovery', 'detail-close:detail-toggle:stage:session:one:synthetic-card:discovery', 'project-scope']) {
      await press(d, tree, fragment); tree = await render(); trees.push(tree);
    }
    await press(d, tree, 'wirbtn-close:'); trees.push(await render());
    await d.invoke('command.run');
  }
  d.setFail(); trees.push(await render());
  return serialize({ trees, calls: d.calls });
}
export async function hostCases(hooks) {
  return { native: await hostSequence(hooks, false), client: await hostSequence(hooks, true) };
}
