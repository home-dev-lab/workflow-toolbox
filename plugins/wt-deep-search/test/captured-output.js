export function appendValue(values) {
  return (_path, value) => values.push(value);
}

export function outputWriter(output, channel) {
  return text => { output[channel] += text; };
}
