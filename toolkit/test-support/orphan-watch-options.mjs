export function orphanWatchOption(name) {
  return { value: name === 'lane_stall_minutes' ? 1 : 'observe' }
}
