import type { Syndik8Config, Syndik8Env } from '../config.js';
import type { EmailTransport } from './interface.js';
import { ResendTransport } from './resend.js';
import { SesTransport } from './ses.js';

function requireSecret(value: string | undefined, name: string): string {
  if (!value || !value.trim()) {
    throw new Error(`syndik8 transport: missing required secret ${name}`);
  }
  return value.trim();
}

export function createTransport(
  config: Syndik8Config,
  env: Syndik8Env,
  fetchImpl?: typeof fetch,
): EmailTransport {
  const provider = config.transport.provider;

  if (provider === 'resend') {
    const apiKey = requireSecret(env.RESEND_API_KEY, 'RESEND_API_KEY');
    const webhookSecret = requireSecret(env.RESEND_WEBHOOK_SECRET, 'RESEND_WEBHOOK_SECRET');
    return new ResendTransport({
      apiKey,
      webhookSecret,
      fetchImpl,
    });
  }

  if (provider === 'ses') {
    const accessKeyId = requireSecret(env.AWS_ACCESS_KEY_ID, 'AWS_ACCESS_KEY_ID');
    const secretAccessKey = requireSecret(env.AWS_SECRET_ACCESS_KEY, 'AWS_SECRET_ACCESS_KEY');
    const region = requireSecret(env.SES_REGION, 'SES_REGION');
    const snsTopicArn = requireSecret(env.SES_SNS_TOPIC_ARN, 'SES_SNS_TOPIC_ARN');
    return new SesTransport({
      accessKeyId,
      secretAccessKey,
      region,
      snsTopicArn,
      configurationSetName: env.SES_CONFIGURATION_SET,
      fetchImpl,
    });
  }

  const exhaustiveCheck: never = provider;
  throw new Error(`syndik8 transport: unsupported provider "${String(exhaustiveCheck)}"`);
}
