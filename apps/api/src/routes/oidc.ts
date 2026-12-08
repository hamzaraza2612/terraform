import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { keys } from '../keys.js';

// Bunyaad is an OIDC issuer. A customer adds it once as an identity provider in AWS IAM,
// Azure Entra ID (federated credential) or GCP workload identity, and trusts a role for a
// subject like "org:acme:project:shop:env:prod:*". Runs then get 1-hour tokens; no keys are stored.
export default async function routes(app: FastifyInstance) {
  app.get('/.well-known/openid-configuration', async (req, reply) => {
    reply.header('cache-control', 'public, max-age=3600');
    return {
      issuer: config.publicUrl,
      jwks_uri: `${config.publicUrl}/.well-known/jwks.json`,
      response_types_supported: ['id_token'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      claims_supported: ['sub', 'aud', 'exp', 'iat', 'iss', 'jti', 'run_id', 'run_kind', 'environment', 'project', 'org'],
      scopes_supported: ['openid'],
    };
  });
  app.get('/.well-known/jwks.json', async (req, reply) => {
    reply.header('cache-control', 'public, max-age=3600');
    return { keys: [(await keys()).jwk] };
  });
}
