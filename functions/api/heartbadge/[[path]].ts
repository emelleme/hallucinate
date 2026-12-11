import { handleHeartbadgeRequest, type HeartbadgeEnv } from '../../_lib/heartbadge.ts'

interface PagesContext {
  request: Request
  env: HeartbadgeEnv
}

export const onRequest = async (context: PagesContext): Promise<Response> => {
  return handleHeartbadgeRequest(context.request, context.env)
}
