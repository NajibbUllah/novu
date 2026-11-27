import { expect } from 'chai';
import { getSwaggerServers, NOVU_CLOUD_SERVERS } from './swagger-servers';

describe('getSwaggerServers', () => {
  const selfHosted = { IS_SELF_HOSTED: 'true' };

  it('should list the self-hosted API_ROOT_URL first, followed by the Novu Cloud servers', () => {
    expect(getSwaggerServers({ ...selfHosted, API_ROOT_URL: 'http://localhost:3000' })).to.deep.equal([
      'http://localhost:3000',
      'https://api.novu.co',
      'https://eu.api.novu.co',
    ]);
  });

  it('should return only the Novu Cloud servers when not self-hosted', () => {
    expect(getSwaggerServers({ API_ROOT_URL: 'https://api.novu-staging.co' })).to.deep.equal(NOVU_CLOUD_SERVERS);
    expect(getSwaggerServers({ IS_SELF_HOSTED: 'false', API_ROOT_URL: 'http://localhost:3000' })).to.deep.equal(
      NOVU_CLOUD_SERVERS
    );
  });

  it('should return only the Novu Cloud servers while generating the SDK spec', () => {
    expect(
      getSwaggerServers({ ...selfHosted, LOCAL_SWAGGER_GENERATION: 'true', API_ROOT_URL: 'http://127.0.0.1:3000' })
    ).to.deep.equal(NOVU_CLOUD_SERVERS);
  });

  it('should return only the Novu Cloud servers when API_ROOT_URL is missing or blank', () => {
    expect(getSwaggerServers(selfHosted)).to.deep.equal(NOVU_CLOUD_SERVERS);
    expect(getSwaggerServers({ ...selfHosted, API_ROOT_URL: '   ' })).to.deep.equal(NOVU_CLOUD_SERVERS);
  });

  it('should strip trailing slashes and surrounding whitespace', () => {
    expect(getSwaggerServers({ ...selfHosted, API_ROOT_URL: '  https://novu.example.com/api//  ' })[0]).to.equal(
      'https://novu.example.com/api'
    );
  });

  it('should not duplicate a Novu Cloud server', () => {
    expect(getSwaggerServers({ ...selfHosted, API_ROOT_URL: 'https://api.novu.co/' })).to.deep.equal(
      NOVU_CLOUD_SERVERS
    );
  });
});
