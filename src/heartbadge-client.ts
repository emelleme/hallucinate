/**
 * HeartBadge + WebAuthn Level 3 Passkey client for Hallucinate.
 *
 * Talks exclusively to same-origin `/api/heartbadge/*` Cloudflare Pages endpoints
 * so secrets and raw HeartCode tokens stay strictly inside HttpOnly cookies.
 */

export const HEARTCODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const DEVICE_FINGERPRINT_KEY = 'hallucinate_device_fp_v1'

export interface HeartbadgeCapabilities {
  heartcodeEnabled: boolean
  passkeysEnabled: boolean
  oidcEnabled: boolean
  heartbadgeOrigin: string
  rpId: string
}

export interface HeartbadgeSession {
  method: 'heartcode' | 'passkey' | 'oidc' | 'test_pass'
  memberRef: string | null
  displayId: string | null
  badgeTier: string | null
  founder: boolean
  group: number | null
  passkeyCount: number
  expiresAt: string | null
  grant: {
    grants: string[]
    maxRaces: number | null
    racesUsed: number
  } | null
}

export interface HeartbadgePairState {
  code: string
  claimId: string
  expiresAt: string
  pollIntervalMs: number
  approveUrl: string
}

export interface HeartbadgePasskey {
  id: string
  deviceLabel: string
  createdAt: string
  lastUsedAt: string | null
}

export interface HeartbadgePasskeyFlow {
  mode: 'enroll' | 'manage'
  registrationOptions: Record<string, unknown> | null
}

export interface HeartbadgeSnapshot {
  connected: boolean
  session: HeartbadgeSession | null
  capabilities: HeartbadgeCapabilities
  pair: HeartbadgePairState | null
  passkeyFlow: HeartbadgePasskeyFlow | null
  passkeys: HeartbadgePasskey[]
  browserSupportsPasskeys: boolean
  lastNotice: string
  lastError: string
  offlineMode: boolean
}

function base64UrlToUint8(value: string): Uint8Array<ArrayBuffer> {
  const clean = String(value).replace(/-/g, '+').replace(/_/g, '/')
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4)
  const binary = atob(padded)
  const output = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index)
  }
  return output
}

function uint8ToBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let binary = ''
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function supportsBrowserPasskeys(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.credentials?.create) &&
    Boolean(navigator.credentials?.get)
  )
}

function getFriendlyDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Personal device'
  const ua = navigator.userAgent || ''
  if (/iPhone/i.test(ua)) return 'iPhone'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return 'Android phone'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac'
  if (/Windows/i.test(ua)) return 'Windows PC'
  return 'Personal device'
}

export function normalizeHeartCode(value: string): string {
  return String(value || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
}

export function formatHeartCode(value: string): string {
  const normalized = normalizeHeartCode(value).slice(0, 8)
  if (normalized.length <= 4) return normalized
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`
}

export function isWellFormedHeartCode(value: string): boolean {
  const normalized = normalizeHeartCode(value)
  if (normalized.length !== 8) return false
  for (const ch of normalized) {
    if (!HEARTCODE_ALPHABET.includes(ch)) return false
  }
  return true
}

export function getOrCreateDeviceFingerprint(): string {
  if (typeof localStorage === 'undefined') return 'node-test-client'
  try {
    const existing = localStorage.getItem(DEVICE_FINGERPRINT_KEY)
    if (existing && existing.length >= 12) return existing
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `hlt_${crypto.randomUUID().replace(/-/g, '')}`
        : `hlt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
    localStorage.setItem(DEVICE_FINGERPRINT_KEY, generated)
    return generated
  } catch {
    return `hlt_${Date.now().toString(36)}`
  }
}

function getDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Hallucinate · Web Client'
  const ua = navigator.userAgent || ''
  if (/iPhone|iPad|iPod/i.test(ua)) return 'Hallucinate · iOS'
  if (/Android/i.test(ua)) return 'Hallucinate · Android'
  if (/Mac OS X/i.test(ua)) return 'Hallucinate · macOS'
  if (/Windows/i.test(ua)) return 'Hallucinate · Windows'
  return 'Hallucinate · Browser'
}

const OIDC_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'HeartBadge sign-in was cancelled.',
  invalid_state: 'Your HeartBadge sign-in window expired. Try connecting again.',
  token_exchange_failed: 'Could not complete HeartBadge verification. Please try again.',
  verification_failed: 'HeartBadge token verification failed. Please retry.',
  oidc_not_configured: 'One-click HeartBadge login is not enabled on this host — pair with HeartCode below.',
  oidc_unavailable: 'HeartBadge is momentarily unreachable. Retry in a few seconds.',
  oidc_failed: 'HeartBadge sign-in could not be completed. Please try again.',
}

export class HeartBadgeClient {
  fingerprint = getOrCreateDeviceFingerprint()
  connected = false
  session: HeartbadgeSession | null = null
  capabilities: HeartbadgeCapabilities = {
    heartcodeEnabled: false,
    passkeysEnabled: false,
    oidcEnabled: false,
    heartbadgeOrigin: 'https://heartbadge.com',
    rpId: 'hallucinate',
  }
  pair: HeartbadgePairState | null = null
  passkeyFlow: HeartbadgePasskeyFlow | null = null
  passkeys: HeartbadgePasskey[] = []
  pollTimer: ReturnType<typeof setTimeout> | null = null
  countdownTimer: ReturnType<typeof setInterval> | null = null
  lastNotice = ''
  lastError = ''
  offlineMode = false
  onChange: ((snapshot: HeartbadgeSnapshot) => void) | null = null

  emit() {
    this.onChange?.(this.getSnapshot())
  }

  getSnapshot(): HeartbadgeSnapshot {
    return {
      connected: this.connected,
      session: this.session,
      capabilities: this.capabilities,
      pair: this.pair,
      passkeyFlow: this.passkeyFlow,
      passkeys: this.passkeys,
      browserSupportsPasskeys: supportsBrowserPasskeys(),
      lastNotice: this.lastNotice,
      lastError: this.lastError,
      offlineMode: this.offlineMode,
    }
  }

  isGateEnabled(): boolean {
    return (
      this.capabilities.heartcodeEnabled ||
      this.capabilities.passkeysEnabled ||
      this.capabilities.oidcEnabled
    )
  }

  readUrlFeedback(): { handoffToken: string; action: string } | null {
    if (typeof window === 'undefined' || !window.location?.search) return null
    const url = new URL(window.location.href)
    const err = url.searchParams.get('hb_error')
    const ok = url.searchParams.get('hb_connected')
    const handoffToken = url.searchParams.get('passkey_handoff')
    const handoffAction = url.searchParams.get('action')
    if (err) {
      this.lastError = OIDC_ERROR_MESSAGES[err] || OIDC_ERROR_MESSAGES.oidc_failed!
      url.searchParams.delete('hb_error')
    }
    if (ok) {
      this.lastNotice = 'HeartBadge connected — cleared to enter Hallucinate!'
      url.searchParams.delete('hb_connected')
    }
    if (handoffToken) {
      url.searchParams.delete('passkey_handoff')
      url.searchParams.delete('action')
    }
    if (err || ok || handoffToken) {
      window.history.replaceState({}, '', url.pathname + url.search + url.hash)
    }
    return handoffToken ? { handoffToken, action: handoffAction || 'enroll' } : null
  }

  async init(): Promise<HeartbadgeSnapshot> {
    const handoff = this.readUrlFeedback()
    await this.refreshStatus()
    if (handoff?.handoffToken) {
      await this.consumePasskeyHandoff(handoff.handoffToken)
    }
    this.emit()
    return this.getSnapshot()
  }

  async refreshStatus(): Promise<HeartbadgeSnapshot> {
    if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
      this.offlineMode = true
      this.lastError = 'Open Hallucinate at https://party.alta.live to verify your HeartBadge.'
      this.emit()
      return this.getSnapshot()
    }
    try {
      const response = await fetch('/api/heartbadge/status', {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      const data = (await response.json().catch(() => ({}))) as {
        capabilities?: Partial<HeartbadgeCapabilities>
        connected?: boolean
        session?: HeartbadgeSession | null
        reason?: string
      }
      if (!response.ok || !data?.capabilities) {
        this.offlineMode = true
        this.lastError = 'HeartBadge verification service is temporarily unavailable.'
        this.emit()
        return this.getSnapshot()
      }
      this.offlineMode = false
      this.capabilities = { ...this.capabilities, ...data.capabilities }
      this.connected = Boolean(data.connected && data.session)
      this.session = this.connected ? data.session ?? null : null
      if (!this.connected && data.reason === 'disconnected') {
        this.lastError = 'Hallucinate was disconnected in HeartDash. Connect your HeartBadge again to enter.'
      } else if (!this.connected && data.reason === 'race_cap_reached') {
        this.lastError = 'Your HeartCode pass reached its entry limit — pair or redeem a fresh HeartCode.'
      } else if (!this.connected && (data.reason === 'expired' || data.reason === 'revoked')) {
        this.lastError = 'Your previous HeartBadge pass expired or was revoked. Reconnect to enter.'
      }
    } catch {
      this.offlineMode = true
      this.lastError = 'HeartBadge verification API is unreachable right now. Retry in a moment.'
    }
    this.emit()
    return this.getSnapshot()
  }

  async consumePasskeyHandoff(handoffToken: string): Promise<{ ok: boolean }> {
    this.lastError = ''
    this.lastNotice = ''
    try {
      const response = await fetch('/api/heartbadge/passkey/handoff', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handoffToken }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        purpose?: string
        session?: HeartbadgeSession
        passkeys?: HeartbadgePasskey[]
        registrationOptions?: Record<string, unknown> | null
        message?: string
      }
      if (!response.ok || !data?.ok || !data.session) {
        this.lastError =
          data?.message || 'That passkey link expired or was already used. Tap Add game passkey from HeartDash.'
        this.emit()
        return { ok: false }
      }
      this.stopPolling()
      this.pair = null
      this.connected = true
      this.session = data.session
      this.passkeys = Array.isArray(data.passkeys) ? data.passkeys : []
      this.passkeyFlow = {
        mode: data.purpose === 'manage_passkeys' ? 'manage' : 'enroll',
        registrationOptions: data.registrationOptions || null,
      }
      this.emit()
      return { ok: true }
    } catch {
      this.lastError = 'Could not complete HeartDash passkey handoff. Check your connection.'
      this.emit()
      return { ok: false }
    }
  }

  async enrollGamePasskey(): Promise<{ ok: boolean }> {
    this.lastError = ''
    this.lastNotice = ''
    if (!supportsBrowserPasskeys()) {
      this.lastError = 'Passkeys are not supported in this browser.'
      this.emit()
      return { ok: false }
    }
    try {
      let options = this.passkeyFlow?.registrationOptions as
        | (Record<string, unknown> & {
            challenge: string
            user: { id: string; name: string; displayName: string }
            excludeCredentials?: Array<{ id: string }>
          })
        | null

      if (!options) {
        const startResponse = await fetch('/api/heartbadge/passkey/register/start', {
          method: 'POST',
          credentials: 'same-origin',
        })
        const startData = (await startResponse.json().catch(() => ({}))) as {
          ok?: boolean
          options?: typeof options
          message?: string
        }
        if (!startResponse.ok || !startData?.ok || !startData.options) {
          this.lastError = startData?.message || 'Unable to start passkey registration.'
          this.emit()
          return { ok: false }
        }
        options = startData.options
      }

      const publicKey: PublicKeyCredentialCreationOptions = {
        ...(options as unknown as PublicKeyCredentialCreationOptions),
        challenge: base64UrlToUint8(options.challenge),
        user: {
          ...options.user,
          id: base64UrlToUint8(options.user.id),
        },
        excludeCredentials: (options.excludeCredentials || []).map(item => ({
          type: 'public-key' as const,
          id: base64UrlToUint8(item.id),
        })),
      }

      const created = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null
      if (!created || !created.response) {
        this.lastError = 'Passkey creation was cancelled.'
        this.emit()
        return { ok: false }
      }

      const attestation = created.response as AuthenticatorAttestationResponse
      const payload = {
        challenge: options.challenge,
        deviceLabel: getFriendlyDeviceName(),
        credential: {
          id: created.id,
          rawId: uint8ToBase64Url(created.rawId),
          type: created.type,
          response: {
            clientDataJSON: uint8ToBase64Url(attestation.clientDataJSON),
            attestationObject: uint8ToBase64Url(attestation.attestationObject),
            transports: typeof attestation.getTransports === 'function' ? attestation.getTransports() : [],
          },
        },
      }

      const finishResponse = await fetch('/api/heartbadge/passkey/register/finish', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const finishData = (await finishResponse.json().catch(() => ({}))) as {
        ok?: boolean
        passkeys?: HeartbadgePasskey[]
        session?: HeartbadgeSession
        message?: string
      }
      if (!finishResponse.ok || !finishData?.ok) {
        this.lastError = finishData?.message || 'Could not save your Hallucinate passkey.'
        if (this.passkeyFlow) this.passkeyFlow.registrationOptions = null
        this.emit()
        return { ok: false }
      }

      this.passkeys = Array.isArray(finishData.passkeys) ? finishData.passkeys : []
      if (finishData.session) this.session = finishData.session
      this.passkeyFlow = null
      this.lastNotice = 'Hallucinate passkey ready — next time tap Sign in with Passkey to enter!'
      this.emit()
      return { ok: true }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const message = error instanceof Error ? error.message : 'Unable to register passkey.'
      this.lastError =
        name === 'NotAllowedError'
          ? 'Passkey prompt was dismissed. You can still enter now or add one later from HeartDash.'
          : message
      if (this.passkeyFlow) this.passkeyFlow.registrationOptions = null
      this.emit()
      return { ok: false }
    }
  }

  async signInWithPasskey(): Promise<{ ok: boolean }> {
    this.lastError = ''
    this.lastNotice = ''
    if (!supportsBrowserPasskeys()) {
      this.lastError = 'Passkeys are not supported in this browser.'
      this.emit()
      return { ok: false }
    }
    try {
      const startResponse = await fetch('/api/heartbadge/passkey/login/start', {
        method: 'POST',
        credentials: 'same-origin',
      })
      const startData = (await startResponse.json().catch(() => ({}))) as {
        ok?: boolean
        options?: { rpId: string; challenge: string; timeout?: number }
        message?: string
      }
      if (!startResponse.ok || !startData?.ok || !startData.options) {
        this.lastError = startData?.message || 'Unable to start passkey sign-in.'
        this.emit()
        return { ok: false }
      }

      const opts = startData.options
      const assertion = (await navigator.credentials.get({
        publicKey: {
          rpId: opts.rpId,
          challenge: base64UrlToUint8(opts.challenge),
          timeout: opts.timeout || 300_000,
          userVerification: 'required',
          allowCredentials: [],
        },
      })) as PublicKeyCredential | null
      if (!assertion || !assertion.response) {
        this.lastError = 'Passkey sign-in was cancelled.'
        this.emit()
        return { ok: false }
      }

      const assertionResponse = assertion.response as AuthenticatorAssertionResponse
      const finishResponse = await fetch('/api/heartbadge/passkey/login/finish', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challenge: opts.challenge,
          credential: {
            id: assertion.id,
            rawId: uint8ToBase64Url(assertion.rawId),
            type: assertion.type,
            response: {
              clientDataJSON: uint8ToBase64Url(assertionResponse.clientDataJSON),
              authenticatorData: uint8ToBase64Url(assertionResponse.authenticatorData),
              signature: uint8ToBase64Url(assertionResponse.signature),
              userHandle: assertionResponse.userHandle
                ? uint8ToBase64Url(assertionResponse.userHandle)
                : undefined,
            },
          },
        }),
      })
      const finishData = (await finishResponse.json().catch(() => ({}))) as {
        ok?: boolean
        session?: HeartbadgeSession
        message?: string
      }
      if (!finishResponse.ok || !finishData?.ok || !finishData.session) {
        this.lastError = finishData?.message || 'Could not verify your Hallucinate passkey.'
        this.emit()
        return { ok: false }
      }

      this.stopPolling()
      this.pair = null
      this.passkeyFlow = null
      this.connected = true
      this.session = finishData.session
      this.lastNotice = 'Passkey verified — welcome to Hallucinate!'
      this.emit()
      return { ok: true }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const message = error instanceof Error ? error.message : 'Passkey sign-in failed.'
      this.lastError =
        name === 'NotAllowedError'
          ? 'Passkey prompt cancelled. Connect your badge below or try again.'
          : message
      this.emit()
      return { ok: false }
    }
  }

  async loadPasskeys(): Promise<HeartbadgePasskey[]> {
    if (!this.connected || !this.capabilities.passkeysEnabled) return []
    try {
      const response = await fetch('/api/heartbadge/passkey/list', {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      const data = (await response.json().catch(() => ({}))) as { passkeys?: HeartbadgePasskey[] }
      if (response.ok && Array.isArray(data.passkeys)) {
        this.passkeys = data.passkeys
        this.emit()
      }
    } catch {
      // ignore transient network failures on list
    }
    return this.passkeys
  }

  async removePasskey(credentialId: string): Promise<{ ok: boolean }> {
    this.lastError = ''
    try {
      const response = await fetch(`/api/heartbadge/passkey/${encodeURIComponent(credentialId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        passkeys?: HeartbadgePasskey[]
        passkeyCount?: number
        message?: string
      }
      if (response.ok && data?.ok) {
        this.passkeys = Array.isArray(data.passkeys) ? data.passkeys : []
        if (this.session) {
          this.session = { ...this.session, passkeyCount: data.passkeyCount ?? this.passkeys.length }
        }
        this.lastNotice = 'Passkey removed from Hallucinate.'
        this.emit()
        return { ok: true }
      }
      this.lastError = data?.message || 'Could not remove that passkey.'
    } catch {
      this.lastError = 'Network error removing passkey.'
    }
    this.emit()
    return { ok: false }
  }

  clearPasskeyFlow() {
    this.passkeyFlow = null
    this.lastError = ''
    this.emit()
  }

  stopPolling() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer)
      this.countdownTimer = null
    }
  }

  async startPairing(): Promise<HeartbadgePairState | null> {
    this.stopPolling()
    this.lastError = ''
    this.lastNotice = ''
    this.pair = null
    this.emit()

    if (!this.capabilities.heartcodeEnabled) {
      this.lastError = 'HeartCode pairing is finishing configuration on this host.'
      this.emit()
      return null
    }

    try {
      const response = await fetch('/api/heartbadge/pair/start', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fingerprint: this.fingerprint,
          label: getDeviceLabel(),
        }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        code?: string
        claimId?: string
        expiresAt?: string
        pollIntervalMs?: number
        approveUrl?: string
        error?: string
        message?: string
      }
      if (!response.ok || !data?.ok || !data.code || !data.claimId || !data.expiresAt || !data.approveUrl) {
        this.lastError = data?.error || data?.message || 'Unable to generate a HeartCode right now.'
        this.emit()
        return null
      }
      this.pair = {
        code: data.code,
        claimId: data.claimId,
        expiresAt: data.expiresAt,
        pollIntervalMs: Math.max(1500, Number(data.pollIntervalMs || 2000)),
        approveUrl: data.approveUrl,
      }
      this.emit()
      this.schedulePoll()
      this.countdownTimer = setInterval(() => {
        if (!this.pair) {
          this.stopPolling()
          return
        }
        if (Date.now() >= Date.parse(this.pair.expiresAt)) {
          this.stopPolling()
          this.pair = null
          this.lastError = 'Pairing code expired — tap New Code for a fresh HeartCode.'
        }
        this.emit()
      }, 1000)
      return this.pair
    } catch {
      this.lastError = 'Could not reach HeartBadge pairing service. Check your connection and retry.'
      this.emit()
      return null
    }
  }

  private schedulePoll() {
    if (!this.pair || this.connected) return
    this.pollTimer = setTimeout(() => {
      void this.pollOnce()
    }, this.pair.pollIntervalMs)
  }

  async pollOnce() {
    if (!this.pair || this.connected) return
    const { claimId, code } = this.pair
    try {
      const qs = new URLSearchParams({ claimId, fingerprint: this.fingerprint, code })
      const response = await fetch(`/api/heartbadge/pair/poll?${qs.toString()}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        state?: string
        session?: HeartbadgeSession
        error?: string
      }
      if (response.ok && data?.ok && data.state === 'redeemed' && data.session) {
        this.stopPolling()
        this.pair = null
        this.connected = true
        this.session = data.session
        this.lastError = ''
        this.lastNotice = 'HeartBadge paired — cleared to enter Hallucinate!'
        this.emit()
        return
      }
      if (data?.state === 'expired' || data?.state === 'revoked') {
        this.stopPolling()
        this.pair = null
        this.lastError =
          data.state === 'revoked'
            ? 'Pairing request was cancelled on HeartBadge.'
            : 'Pairing code expired — tap New Code for a fresh HeartCode.'
        this.emit()
        return
      }
      if (!response.ok && data?.error) {
        this.stopPolling()
        this.pair = null
        this.lastError = data.error
        this.emit()
        return
      }
    } catch {
      // keep polling across transient network errors
    }
    this.schedulePoll()
  }

  async redeemCode(rawCode: string): Promise<{ ok: boolean; error?: string }> {
    this.lastError = ''
    this.lastNotice = ''
    const formatted = formatHeartCode(rawCode)
    if (!isWellFormedHeartCode(formatted)) {
      this.lastError = 'Enter a valid 8-character HeartCode (e.g. XABC-Y234; letters I, O and 0, 1 are never used).'
      this.emit()
      return { ok: false, error: this.lastError }
    }
    try {
      const response = await fetch('/api/heartbadge/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: formatted, fingerprint: this.fingerprint }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        session?: HeartbadgeSession
        retryAfterSec?: number
        message?: string
        error?: string
      }
      if (response.ok && data?.ok && data.session) {
        this.stopPolling()
        this.pair = null
        this.connected = true
        this.session = data.session
        this.lastError = ''
        this.lastNotice = 'HeartCode redeemed — cleared to enter Hallucinate!'
        this.emit()
        return { ok: true }
      }
      const retryNote = data?.retryAfterSec ? ` Try again in ${data.retryAfterSec}s.` : ''
      this.lastError = `${data?.message || data?.error || 'Could not redeem that HeartCode.'}${retryNote}`
      this.emit()
      return { ok: false, error: this.lastError }
    } catch {
      this.lastError = 'Network error redeeming HeartCode. Please retry.'
      this.emit()
      return { ok: false, error: this.lastError }
    }
  }

  async authorizeEntryStart(): Promise<{ allowed: boolean; reason?: string }> {
    if (!this.isGateEnabled()) {
      return { allowed: true }
    }
    if (!this.connected) {
      this.lastError = 'Connect your HeartBadge to enter Hallucinate!'
      this.emit()
      return { allowed: false, reason: 'not_connected' }
    }
    try {
      const response = await fetch('/api/heartbadge/entry-start', {
        method: 'POST',
        credentials: 'same-origin',
      })
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean
        valid?: boolean
        session?: HeartbadgeSession
        reason?: string
      }
      if (response.ok && data?.ok && data.valid && data.session) {
        this.session = data.session
        this.connected = true
        this.emit()
        return { allowed: true }
      }
      this.connected = false
      this.session = null
      const reason = data?.reason || 'expired'
      this.lastError =
        reason === 'disconnected'
          ? 'Hallucinate was disconnected in HeartDash. Connect your HeartBadge again to enter.'
          : reason === 'badge_required'
            ? 'An active HeartBadge membership is required to enter.'
            : reason === 'race_cap_reached'
              ? 'All uses on this HeartCode pass have been used. Pair or redeem a fresh HeartCode.'
              : reason === 'revoked'
                ? 'Your HeartBadge pass was revoked on HeartBadge. Reconnect to continue.'
                : 'Your HeartBadge session expired. Reconnect to enter!'
      this.emit()
      return { allowed: false, reason }
    } catch {
      this.lastError = 'Could not verify your HeartBadge session before entering. Please check connection.'
      this.emit()
      return { allowed: false, reason: 'network_error' }
    }
  }

  async disconnect() {
    this.stopPolling()
    this.pair = null
    this.passkeyFlow = null
    this.passkeys = []
    try {
      await fetch('/api/heartbadge/logout', { method: 'POST', credentials: 'same-origin' })
    } catch {
      // clear local state even if network request fails
    }
    this.connected = false
    this.session = null
    this.lastNotice = ''
    this.lastError = ''
    this.emit()
  }
}
