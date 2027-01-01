/** The file names a POSIX host gives to a process's own standard input. */
export const STDIN_PATHS = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'])
