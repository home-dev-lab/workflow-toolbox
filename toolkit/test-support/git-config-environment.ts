/** Seal the supplied worker environment before any fixture launches Git. */
export function isolateGitEnvironment(env: NodeJS.ProcessEnv, globalConfig: string): void {
  env.GIT_CONFIG_GLOBAL = globalConfig
  env.GIT_CONFIG_NOSYSTEM = '1'
  delete env.GIT_CONFIG_PARAMETERS
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key]
  }
  delete env.SSH_AUTH_SOCK
}
