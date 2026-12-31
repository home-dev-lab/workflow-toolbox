/** Keep home, user information and temporary files inside the same fixture root. */
export function fixtureOs(root: string) {
  return { homedir: () => root, userInfo: () => ({ homedir: root }), tmpdir: () => root }
}
