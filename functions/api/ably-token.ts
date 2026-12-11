import * as Ably from 'ably'
import {
  isHeartbadgeConfigured,
  readVerifiedHeartbadgeSession,
  type HeartbadgeEnv,
} from '../_lib/heartbadge.ts'
import { roomCount } from '../../src/protocol.ts'

interface Env extends HeartbadgeEnv {
  ABLY_API_KEY?: string
}

const loftSlugPattern = /^[A-Za-z0-9_-]+$/

function jsonNoStore(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  })
}

export const onRequest = async (context: { env: Env; request: Request }): Promise<Response> => {
  const apiKey = context.env.ABLY_API_KEY
  if (!apiKey) {
    return jsonNoStore({ error: 'realtime unavailable' }, 503)
  }

  let clientId: string
  if (isHeartbadgeConfigured(context.env)) {
    const session = await readVerifiedHeartbadgeSession(context.request, context.env)
    if (!session?.memberRef) {
      return jsonNoStore({ error: 'membership proof required' }, 401)
    }
    clientId = `hb_${session.memberRef}`
  } else {
    clientId = `guest_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
  }

  const incoming = new URL(context.request.url)
  const space = (incoming.searchParams.get('space') || 'default').trim() || 'default'
  if (space !== 'default' && !loftSlugPattern.test(space)) {
    return jsonNoStore({ error: 'invalid_space' }, 400)
  }

  const channels = Array.from({ length: roomCount }, (_, index) => `${space}:room:${index}`)
  const capability = Object.fromEntries(channels.map(channel => [channel, ['publish', 'subscribe', 'presence']]))

  try {
    const client = new Ably.Rest({ key: apiKey })
    const tokenRequest = await client.auth.createTokenRequest({
      clientId,
      capability: JSON.stringify(capability),
      ttl: 600000,
    })
    return jsonNoStore(tokenRequest)
  } catch (error) {
    console.error('[api.ably-token]', error)
    return jsonNoStore({ error: 'realtime unavailable' }, 503)
  }
}
