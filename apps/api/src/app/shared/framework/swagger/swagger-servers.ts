export const NOVU_CLOUD_SERVERS = ['https://api.novu.co', 'https://eu.api.novu.co'];

/**
 * Servers listed in the OpenAPI document.
 *
 * On self-hosted deployments (IS_SELF_HOSTED=true) the instance's own API_ROOT_URL is listed first,
 * so Swagger UI "Try it out" targets that instance by default while the Novu Cloud servers remain
 * selectable. Novu Cloud and the SDK spec generation (LOCAL_SWAGGER_GENERATION=true) keep the
 * Novu Cloud servers only.
 */
export function getSwaggerServers(env: Record<string, string | undefined> = process.env): string[] {
  const isSelfHosted = env.IS_SELF_HOSTED === 'true';
  const isSdkGeneration = env.LOCAL_SWAGGER_GENERATION === 'true';
  const apiRootUrl = env.API_ROOT_URL?.trim().replace(/\/+$/, '');

  if (!isSelfHosted || isSdkGeneration || !apiRootUrl || NOVU_CLOUD_SERVERS.includes(apiRootUrl)) {
    return NOVU_CLOUD_SERVERS;
  }

  return [apiRootUrl, ...NOVU_CLOUD_SERVERS];
}
