// The `serving` frontmatter field, pure: `serve` gives the rule beside the tool's result, anything else refuses as before.
const FIELD = /^serving\s*:/;
const MODE = /^(['"]?)(serve|refuse)\1(?:\s+#.*)?$/;
const blankOrComment = (line) => !line.trim() || line.trimStart().startsWith('#');

// Returns the frontmatter lines without the field, and the mode when the field is present.
export function servingFrontmatter(lines, name) {
  const kept = [], values = [];
  let inField = false;
  for (const line of lines) {
    if (/^serving(?:\s|:|$)/.test(line)) {
      values.push(line.replace(FIELD, '').trim());
      inField = true;
    } else if (inField && (/^\s/.test(line) || blankOrComment(line))) {
      if (!blankOrComment(line)) values.push(line.trim());
    } else { inField = false; kept.push(line); }
  }
  return values.length ? { lines: kept, ...servingMode(values, name) } : { lines: kept };
}

function servingMode(values, name) {
  const match = values.length === 1 && MODE.exec(values[0]);
  if (match) return { serving: match[2] };
  return { serving: 'refuse', servingWarning: `wt-rules-on-demand: ${name}: invalid serving field ${JSON.stringify(values)}; accepted values: serve, refuse; the field is ignored` };
}

export const ridesAlong = (rule) => rule.serving === 'serve';
export const refusesServing = (rule) => !ridesAlong(rule);
export const servingWarnings = (rules) => rules.flatMap((rule) => rule.servingWarning ? [rule.servingWarning] : []);
