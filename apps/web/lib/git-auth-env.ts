/**
 * The environment that gives Git an Authorization header. Git prints its command
 * in errors, so the credential never goes into an argument or a URL.
 */
export function gitAuthEnv(authHeader: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: ${authHeader}`,
  };
}

/** GitHub's git server takes an installation or bot token as a Basic password. */
export const gitHubAuthHeader = (token: string) =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
