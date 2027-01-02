# One assistant, named assistants, or a workflow?

Choose by the shape of your work:

| Your work | Choose | Why |
|---|---|---|
| One question, one document, or a plan still changing | One assistant | Keep the conversation and decisions together. |
| Independent jobs you want to discuss separately | Several named assistants | Ask “Campaign, revise the headline” or “Accounts, explain this difference” without mixing jobs. |
| The same steps on many items, with a check after each | A workflow | The script repeats the agreed steps, checks each result, and stops when a check fails. |

Named assistants do not require experimental agent teams. Leave
`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` off (its default). Only with teams on does a named
assistant without `isolation` take the teammate path that loses its observer and background
wakeups; leave teams off to avoid that restriction. Names are useful addresses, not a reason
by themselves to build a workflow.

The examples below are **illustrative designs, not measured results**. The JavaScript
sketches use the real Workflow sandbox interface and are checked with the repository's
workflow linter and an execution test using synthetic agent responses. They have not been
run against a live model. A passing check is an assistant's assessment, not proof that the
underlying business facts are correct.

To try a sketch, ask your assistant to save its JavaScript as a workflow file and launch it
with `Workflow({ scriptPath: "<file>", args: { items: [...] } })`. Each item must include the
approved brief and the evidence needed for its check, as text. In this repository, run
`pnpm --dir toolkit wt:check <absolute-file-path>` before launching. These compact sketches
return drafts for your review; they do not publish, contact candidates, or post accounts.
For a process you will keep and repeat, ask `workflow-toolbox:workflow-composer` to turn the
sketch into a maintained toolkit workflow. A workflow runs predefined steps; it is not a
replacement for a conversation when you still need to decide what those steps should be.

## Marketing campaign

**Situation:** You are preparing a product campaign. The audience and offer are still
being decided, while later you will need approved copy for several channels.

**Choice and why:** Start with one assistant to agree the audience and offer. Once the
jobs are independent, use named assistants such as “Campaign” for messaging and “Research”
for audience questions; you can steer each directly. Choose a workflow once every channel
must follow the same draft → claims-and-brand check process.

**Workflow sketch:** Supply one item per channel, including its approved brief, brand
rules, and the source for each product claim. Draft each channel's copy, check it against
those sources, and return only checked drafts. For example, use invented newsletter and
landing-page briefs as the two items.

```js
export const meta = {
  name: 'campaign-copy-check',
  description: 'Draft and check campaign copy for each approved channel brief',
};
const drafts = [];
for (const item of args.items) {
  const draft = await agent('Draft campaign copy using only this brief and its sources: ' + JSON.stringify(item), {
    model: 'sonnet', effort: 'medium',
    schema: { type: 'object', properties: { draft: { type: 'string', minLength: 1, maxLength: 6000 } }, required: ['draft'] },
  });
  if (!draft) throw new Error('Missing draft');
  const check = await agent('Check every claim and brand constraint against the supplied brief. Approve only if all are supported: ' + JSON.stringify({ item, draft }), {
    model: 'opus', effort: 'high',
    schema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] },
  });
  if (!check || check.approved !== true) throw new Error('Check failed');
  drafts.push(draft);
}
return drafts;
```

## Recruitment round

**Situation:** You are organizing interviews for several roles and want consistent,
job-relevant question packs without mixing up the requirements of each role.

**Choice and why:** One assistant is enough to refine a single job description. Several
named assistants fit independent work such as “Interviews” preparing question themes and
“Scheduling” comparing available slots. A workflow fits applying the same preparation and
check to each approved role brief.

**Workflow sketch:** Supply one item per role with its approved requirements and interview
rubric. Draft a question pack, then check every question against that rubric before moving
on. Use fictional role briefs, with no candidate records, to try it. People still conduct
interviews and make hiring decisions.

```js
export const meta = {
  name: 'interview-pack-check',
  description: 'Prepare and check an interview question pack for each role brief',
};
const packs = [];
for (const item of args.items) {
  const draft = await agent('Draft job-relevant interview questions from this role brief and rubric: ' + JSON.stringify(item), {
    model: 'sonnet', effort: 'medium',
    schema: { type: 'object', properties: { draft: { type: 'string', minLength: 1, maxLength: 6000 } }, required: ['draft'] },
  });
  if (!draft) throw new Error('Missing draft');
  const check = await agent('Check each question for relevance to the supplied requirements and rubric. Reject unsupported or personal questions: ' + JSON.stringify({ item, draft }), {
    model: 'opus', effort: 'high',
    schema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] },
  });
  if (!check || check.approved !== true) throw new Error('Check failed');
  packs.push(draft);
}
return packs;
```

## Monthly accounts closing

**Situation:** Each month, you prepare reconciliations and explanatory notes for several
accounts, with supporting figures that a reviewer must be able to trace.

**Choice and why:** Use one assistant to investigate one unexpected balance. Named
assistants such as “Receivables” and “Expenses” fit independent investigations you want to
question separately. Choose a workflow for repeating the same reconciliation-note and
evidence-check steps across the month's account packs.

**Workflow sketch:** Supply one item per account with its ledger extract, statement,
independently calculated reconciliation, and review rules. Draft a note, then check its
figures and explanations against that evidence. Try it with invented account packs, such
as a ledger balance of 120 and statement balance of 100 with a documented timing item of
20. Calculate amounts with accounting software; this sketch reviews notes, not the books.

```js
export const meta = {
  name: 'closing-note-check',
  description: 'Prepare and check closing notes against supplied account evidence',
};
const notes = [];
for (const item of args.items) {
  const draft = await agent('Draft a closing note from this account evidence. Identify unexplained differences; invent no figures: ' + JSON.stringify(item), {
    model: 'sonnet', effort: 'medium',
    schema: { type: 'object', properties: { draft: { type: 'string', minLength: 1, maxLength: 6000 } }, required: ['draft'] },
  });
  if (!draft) throw new Error('Missing draft');
  const check = await agent('Trace every figure and explanation to the supplied reconciliation and sources. Approve only if all agree and no difference is unexplained: ' + JSON.stringify({ item, draft }), {
    model: 'opus', effort: 'high',
    schema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] },
  });
  if (!check || check.approved !== true) throw new Error('Check failed');
  notes.push(draft);
}
return notes;
```
