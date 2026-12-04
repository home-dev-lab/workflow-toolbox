// Independent terminal layout: semantic leaf labels and whole-item flex wrapping.
const children = tree => [Array.isArray(tree?.children) ? tree.children : tree?.props?.children].flat().filter(item => item != null);
const plain = tree => typeof tree === 'string' ? tree : children(tree).map(plain).join('');
const gapOf = props => props.columnGap ?? props.gap ?? 0;

// Independently enumerated terminal-wide blocks, excluding the narrow CJK symbol U+303F.
const doubleCell = /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function clusterCells(value) {
  if (/[\ufe0f\u20e3]|[\u{1f1e6}-\u{1f1ff}]{2}/u.test(value)) return 2;
  const points = Array.from(value);
  return points.reduce((sum, char, index) => {
    if (/[\p{Mark}\p{Format}\u0000-\u001f\u007f-\u009f]/u.test(char)) return sum;
    const selectedEmoji = /\p{Extended_Pictographic}/u.test(char) && points[index + 1] === '\ufe0f';
    return sum + (doubleCell.test(char) || selectedEmoji ? 2 : 1);
  }, 0);
}

function cells(value) {
  return [...graphemes.segment(value)].reduce((sum, { segment }) => sum + clusterCells(segment), 0);
}

function appendGlyphs(output, value, width) {
  for (const { segment } of graphemes.segment(value)) {
    const used = cells(output.at(-1)), size = cells(segment);
    if (used > 0 && used + size > width && size > 0) output.push('');
    output[output.length - 1] += segment;
  }
}

function wordLine(line, width) {
  const output = [''];
  for (const word of line.split(' ')) {
    const used = cells(output.at(-1));
    if (used && cells(word) <= width && used + 1 + cells(word) > width) output.push('');
    else if (used && used < width) output[output.length - 1] += ' ';
    appendGlyphs(output, word, width);
  }
  return output;
}

function wrapText(value, width, mode) {
  return value.split('\n').flatMap(line => {
    if (mode === 'word') return wordLine(line, width);
    const output = [''];
    appendGlyphs(output, line, width);
    return output;
  });
}

function intrinsic(tree) {
  if (typeof tree === 'string') return cells(tree);
  const props = tree.props;
  if (Number.isFinite(props.width)) return props.width;
  if (typeof props.label === 'string') return cells(props.label);
  const widths = children(tree).map(intrinsic);
  const content = props.flexDirection === 'row'
    ? widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * gapOf(props)
    : Math.max(0, ...widths);
  return content + (props.paddingLeft || 0) + (props.paddingRight || 0);
}

function flexLines(items, gap) {
  const height = Math.max(0, ...items.map(item => item.lines.length));
  return Array.from({ length: height }, (_, row) => items.map(item => {
    const value = item.lines[row] || '';
    return value + ' '.repeat(Math.max(0, item.width - cells(value)));
  }).join(' '.repeat(gap)).trimEnd());
}

function rowLayout(tree, available, mode) {
  const output = [], gap = gapOf(tree.props);
  let current = [], used = 0;
  const flush = () => {
    output.push(...flexLines(current, gap));
    current = []; used = 0;
  };
  for (const child of children(tree)) {
    const width = Math.min(available, intrinsic(child));
    if (current.length && used + gap + width > available) flush();
    current.push({ width, lines: layout(child, Math.max(1, width), mode) });
    used += (current.length > 1 ? gap : 0) + width;
  }
  flush();
  return output;
}

function contentLayout(tree, props, available, mode) {
  if (['Text', 'Button', 'Link'].includes(tree.type ?? tree.name)) return wrapText(props.label ?? plain(tree), available, mode);
  if (props.flexDirection === 'row') return rowLayout(tree, available, mode);
  return children(tree).flatMap(child => layout(child, available, mode));
}

export function layout(tree, columns = 40, mode = 'glyph') {
  if (typeof tree === 'string') return wrapText(tree, Math.max(1, columns), mode);
  const props = tree.props;
  const available = Math.max(1, Math.min(columns, props.width ?? columns) - (props.paddingLeft || 0) - (props.paddingRight || 0));
  const lines = contentLayout(tree, props, available, mode);
  while (lines.length < (props.height || 0)) lines.push('');
  return lines.map(line => ' '.repeat(props.paddingLeft || 0) + line);
}
