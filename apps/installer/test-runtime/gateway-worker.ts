// Local-only bindings around the actual production bootstrap entrypoint and DO.
import { DurableObject } from 'cloudflare:workers';
import worker, { AdminState as ProductionAdminState } from '../src/customer-gateway-bootstrap-entrypoint';
import { PUBLIC_ORIGIN } from '../src/constants';
import { generateCloudflareGatewayOwnershipKeyPair, issueCloudflareGatewayOwnershipCertificate } from '../src/cloudflare-gateway-ownership-proof';
import { CUSTOMER_GATEWAY_OWNERSHIP_STATE_KEY, readCustomerGatewayOwnershipState } from '../src/customer-gateway-ownership-state';
import { CustomerBootstrapDurableStatePort } from '../src/customer-bootstrap-durable-state';
import { initialCustomerBootstrapState } from '../src/customer-bootstrap-state';
import { sha256 } from '../src/crypto';

export class AdminState extends ProductionAdminState {
  private readonly fixtureConfig: ReturnType<typeof configuration>;
  constructor(private readonly fixtureContext: DurableObjectState, env: Env) {
    const config = configuration(env);
    super(fixtureContext, config);
    this.fixtureConfig = config;
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/fixture/failed-setup') return super.fetch(request);
    // Seed a synthetic, certified shell after the automatic attempt lost its grant.
    const config = this.fixtureConfig;
    const storage = this.fixtureContext.storage;
    await super.fetch(new Request(new URL('/__ankka/install/status', config.ANKKA_BOOTSTRAP_CALLBACK)));
    const issuer = await generateCloudflareGatewayOwnershipKeyPair();
    config.CLOUDFLARE_OWNERSHIP_ISSUER_PUBLIC_KEY = issuer.publicKey;
    config.ANKKA_BOOTSTRAP_CALLBACK = 'https://synthetic-bootstrap.tenant.workers.dev/__ankka/install/oauth/callback';
    const ownership = await readCustomerGatewayOwnershipState(storage);
    const ownershipCertificate = await issueCloudflareGatewayOwnershipCertificate({
      accountId: config.CLOUDFLARE_ACCOUNT_ID, installId: config.ANKKA_INSTALL_ID,
      worker: { name: config.ANKKA_WORKER_NAME, providerId: '7'.repeat(32) },
      adminStateNamespaceId: '8'.repeat(32), bootstrapCallback: config.ANKKA_BOOTSTRAP_CALLBACK,
      gatewayCallback: 'https://manage.example.com/__ankka/install/oauth/callback',
      publicClientId: config.CLOUDFLARE_CUSTOMER_OAUTH_CLIENT_ID,
      ownershipPublicKey: ownership.publicKey, handoffSha256: 'sha256:' + '5'.repeat(64),
      issuedAt: Date.now(), keyId: config.CLOUDFLARE_OWNERSHIP_ISSUER_KEY_ID,
    }, issuer.privateKey);
    await storage.put(CUSTOMER_GATEWAY_OWNERSHIP_STATE_KEY, {
      ...ownership, ownershipCertificate, bootstrapVersionId: '11111111-1111-4111-8111-111111111111',
    });
    const state = initialCustomerBootstrapState({
      installId: config.ANKKA_INSTALL_ID, bootstrapId: config.ANKKA_BOOTSTRAP_ID,
      secretCommitment: config.ANKKA_BOOTSTRAP_SECRET_SHA256, expiresAt: Number(config.ANKKA_BOOTSTRAP_EXPIRES_AT),
    });
    const saved = await new CustomerBootstrapDurableStatePort(storage).compareAndSet(null, {
      ...state, capabilityUnused: false, session: { secretHash: await sha256('Z'.repeat(43)), expiresAt: Date.now() + 60_000 },
      failureCode: 'revocation_unconfirmed', failureReason: 'grant_lost', cleanup: { phase: 'approval_required' },
    });
    return Response.json({ saved });
  }
}
interface Env { ADMIN_STATE: DurableObjectNamespace; FAULT_STATE: DurableObjectNamespace }
export class FaultState extends DurableObject {
  override async fetch(): Promise<Response> {
    await Promise.resolve();
    throw new Error('synthetic configuration failure');
  }
}
const token = 'A'.repeat(43);
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/fixture/failed-setup') {
      return env.ADMIN_STATE.get(env.ADMIN_STATE.idFromName('v1:management')).fetch(request);
    }
    const fault = path === '/fixture/rejected-configuration';
    const forwarded = new Request('https://bootstrap.example.com' + (fault ? '/__ankka/install/configuration' : path), request);
    return worker.fetch(forwarded, configuration({ ...env, ADMIN_STATE: fault ? env.FAULT_STATE : env.ADMIN_STATE }));
  },
} satisfies ExportedHandler<Env>;

function configuration(env: Env) {
  return {
      ADMIN_STATE: env.ADMIN_STATE,
      CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), ANKKA_INSTALL_ID: 'acg-' + 'b'.repeat(24),
      ANKKA_WORKER_NAME: 'synthetic-bootstrap', ANKKA_GATEWAY_RELEASE: 'gateway-v0.0.1',
      ANKKA_GATEWAY_RELEASE_SHA256: 'sha256:' + 'c'.repeat(64),
      ANKKA_PLAN_ID: 'plan-' + 'd'.repeat(24), ANKKA_PLAN_HASH: 'sha256:' + 'e'.repeat(64),
      ANKKA_BOOTSTRAP_ID: 'boot_' + 'f'.repeat(24), ANKKA_BOOTSTRAP_SECRET_SHA256: 'sha256:' + '1'.repeat(64),
      ANKKA_BOOTSTRAP_EXPIRES_AT: '1900000000000',
      ANKKA_BOOTSTRAP_CALLBACK: 'https://bootstrap.example.com/__ankka/install/oauth/callback',
      ANKKA_INSTALLER_ORIGIN: PUBLIC_ORIGIN, ANKKA_MANAGEMENT_HOSTNAME: 'manage.example.com',
      ANKKA_UPDATE_CHANNEL: 'canary', ANKKA_UPDATE_KEY_ID: 'synthetic', ANKKA_UPDATE_PUBLIC_KEY: token,
      CLOUDFLARE_CUSTOMER_OAUTH_CLIENT_ID: 'g'.repeat(32), CLOUDFLARE_OWNERSHIP_ISSUER_PUBLIC_KEY: token,
      CLOUDFLARE_OWNERSHIP_ISSUER_KEY_ID: 'synthetic', ANKKA_GATEWAY_OWNERSHIP_WRAP_KEY: token,
      ANKKA_BOOTSTRAP_NONCE: token,
  } satisfies Parameters<typeof worker.fetch>[1];
}
