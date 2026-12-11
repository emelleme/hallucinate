/**
 * Server-side HeartBadge integration for Hallucinate (party.alta.live).
 *
 * Implements HeartCode claim codes (QR pair + pre-pass + test passes),
 * WebAuthn Level 3 passkeys stored in PASSKEY_DB, Connected Apps lifecycle
 * synchronization, and optional Proof of Pulse OIDC.
 */

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  first<Row = Record<string, unknown>>(): Promise<Row | null>
  all<Row = Record<string, unknown>>(): Promise<{ results?: Row[] }>
  run(): Promise<unknown>
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike
}

export interface HeartbadgeEnv {
  PASSKEY_DB?: D1DatabaseLike
  HEARTBADGE_RP_KEY?: string
  HEARTBADGE_SESSION_SECRET?: string
  HEARTBADGE_RP_ID?: string
  HEARTBADGE_API_BASE?: string
  HEARTBADGE_TEST_CODES?: string
  HEARTBADGE_OIDC_CLIENT_ID?: string
  HEARTBADGE_OIDC_CLIENT_SECRET?: string
  HEARTBADGE_OIDC_REDIRECT_URI?: string
}

export interface SessionGrant {
  grants: string[]
  maxRaces: number | null
  racesUsed: number
}

export interface SessionClaims {
  memberRef: string | null
  displayId: string | null
  badgeTier: string | null
  founder: boolean
  group: number | null
  expiresAt: string
  grant: SessionGrant | null
  passkeyCount?: number
}

export interface SessionEnvelope extends SessionClaims {
  v: number
  method: 'heartcode' | 'passkey' | 'oidc' | 'test_pass'
  sessionToken?: string
  testCode?: string
  exp: number
}

export interface PasskeyRow {
  credential_id: string
  member_ref: string
  public_key_spki: string
  algorithm: number
  sign_count: number
  device_label: string
  transports_json: string
  created_at: string
  last_used_at: string | null
}

export interface PasskeySummary {
  id: string
  deviceLabel: string
  createdAt: string
  lastUsedAt: string | null
}

export interface HeartbadgeConfig {
  origin: string
  webauthnRpId: string
  apiBase: string
  rpKey: string
  rpId: string
  heartcodeEnabled: boolean
  passkeysEnabled: boolean
  oidcClientId: string
  oidcClientSecret: string
  oidcRedirectUri: string
  oidcEnabled: boolean
  testCodes: string[]
}

const HEARTCODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const SESSION_COOKIE_BASE = 'hallucinate_hb_session'
const OIDC_TX_COOKIE_BASE = 'hallucinate_oidc_tx'
const CHALLENGE_TTL_SEC = 300
const COSE_ALG_ES256 = -7
const COSE_ALG_RS256 = -257
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

interface OidcDiscoveryDoc {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
}

interface JwkKey extends JsonWebKey {
  kid?: string
  alg?: string
  use?: string
}

interface JwksDoc {
  keys?: JwkKey[]
}

let discoveryCache: { url: string | null; data: OidcDiscoveryDoc | null; expiresAt: number } = {
  url: null,
  data: null,
  expiresAt: 0,
}

let jwksCache: { url: string | null; data: JwksDoc | null; expiresAt: number } = {
  url: null,
  data: null,
  expiresAt: 0,
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

function utf8Bytes(value: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferView(textEncoder.encode(value))
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const clean = String(value || '').replace(/-/g, '+').replace(/_/g, '/')
  const pad = '='.repeat((4 - (clean.length % 4)) % 4)
  const binary = atob(clean + pad)
  const output = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index)
  }
  return output
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!)
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const output = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    output[index] = binary.charCodeAt(index)
  }
  return output
}

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return base64UrlEncode(bytes)
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(value)))
  return base64UrlEncode(digest)
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(value)))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

function timingSafeEqual(left: string, right: string): boolean {
  const leftBytes = textEncoder.encode(String(left))
  const rightBytes = textEncoder.encode(String(right))
  if (leftBytes.length !== rightBytes.length) return false
  let diff = 0
  for (let index = 0; index < leftBytes.length; index += 1) {
    diff |= leftBytes[index]! ^ rightBytes[index]!
  }
  return diff === 0
}

function constantTimeBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left[index]! ^ right[index]!
  }
  return diff === 0
}

function normalizeHeartCode(value: string): string {
  return String(value || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
}

function formatHeartCode(value: string): string {
  const normalized = normalizeHeartCode(value).slice(0, 8)
  if (normalized.length <= 4) return normalized
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`
}

function isWellFormedHeartCode(value: string): boolean {
  const normalized = normalizeHeartCode(value)
  if (normalized.length !== 8) return false
  for (const ch of normalized) {
    if (!HEARTCODE_ALPHABET.includes(ch)) return false
  }
  return true
}

async function deriveCookieSecret(env: HeartbadgeEnv): Promise<string> {
  const configured = typeof env.HEARTBADGE_SESSION_SECRET === 'string'
    ? env.HEARTBADGE_SESSION_SECRET.trim()
    : ''
  if (configured) return configured
  const fallbackMaterial = [
    env.HEARTBADGE_RP_KEY || '',
    env.HEARTBADGE_OIDC_CLIENT_SECRET || '',
  ].filter(Boolean).join('|')
  if (!fallbackMaterial) return ''
  return sha256Hex(`hallucinate-hb-cookie-v1::${fallbackMaterial}`)
}

async function signEnvelope(payload: SessionEnvelope | Record<string, unknown>, secret: string): Promise<string> {
  const encodedPayload = base64UrlEncode(utf8Bytes(JSON.stringify(payload)))
  const key = await crypto.subtle.importKey(
    'raw',
    utf8Bytes(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8Bytes(encodedPayload)))
  return `${encodedPayload}.${base64UrlEncode(signature)}`
}

async function verifyEnvelope(token: string | undefined, secret: string): Promise<SessionEnvelope | null> {
  if (!token || !secret || typeof token !== 'string') return null
  const dotIndex = token.indexOf('.')
  if (dotIndex <= 0) return null
  const encodedPayload = token.slice(0, dotIndex)
  const encodedSignature = token.slice(dotIndex + 1)
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      utf8Bytes(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const expectedSignature = base64UrlEncode(
      new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8Bytes(encodedPayload)))
    )
    if (!timingSafeEqual(encodedSignature, expectedSignature)) return null
    const parsed = JSON.parse(textDecoder.decode(base64UrlDecode(encodedPayload))) as SessionEnvelope
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.exp === 'number' && Math.floor(Date.now() / 1000) >= parsed.exp) {
      return null
    }
    return parsed
  } catch (error) {
    console.error('[heartbadge.verifyEnvelope]', error)
    return null
  }
}

async function verifyEd25519IdToken(
  jwt: string,
  jwks: JwksDoc,
  expected: { issuer: string; audience: string; nonce: string }
): Promise<Record<string, unknown>> {
  const parts = String(jwt || '').split('.')
  if (parts.length !== 3) throw new Error('malformed_jwt')
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string]
  const header = JSON.parse(textDecoder.decode(base64UrlDecode(rawHeader))) as {
    alg?: string
    kid?: string
    typ?: string
  }
  const claims = JSON.parse(textDecoder.decode(base64UrlDecode(rawPayload))) as Record<string, unknown>

  if (header.alg !== 'EdDSA') throw new Error(`unsupported_alg_${header.alg}`)
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : []
  const matchingKey = keys.find(
    key => (!header.kid || key.kid === header.kid) && key.kty === 'OKP' && key.crv === 'Ed25519'
  )
  if (!matchingKey) throw new Error('signing_key_not_found')

  const cryptoKey = await crypto.subtle.importKey('jwk', matchingKey, { name: 'Ed25519' }, false, ['verify'])
  const signatureValid = await crypto.subtle.verify(
    'Ed25519',
    cryptoKey,
    base64UrlDecode(rawSignature),
    utf8Bytes(`${rawHeader}.${rawPayload}`)
  )
  if (!signatureValid) throw new Error('invalid_signature')

  const nowSec = Math.floor(Date.now() / 1000)
  if (claims.iss !== expected.issuer) throw new Error('issuer_mismatch')
  const audValid = Array.isArray(claims.aud)
    ? claims.aud.includes(expected.audience)
    : claims.aud === expected.audience
  if (!audValid) throw new Error('audience_mismatch')
  if (typeof claims.exp !== 'number' || nowSec >= claims.exp + 30) throw new Error('token_expired')
  if (expected.nonce && claims.nonce !== expected.nonce) throw new Error('nonce_mismatch')
  if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('missing_sub')

  return claims
}

// ── WebAuthn Level 3 Verification (CBOR + COSE + ES256/RS256) ────────────────

function decodeCbor(data: Uint8Array): unknown {
  let offset = 0
  const readByte = () => {
    if (offset >= data.length) throw new Error('cbor_eof')
    return data[offset++]!
  }
  const readBytes = (length: number): Uint8Array => {
    if (offset + length > data.length) throw new Error('cbor_eof')
    const slice = data.slice(offset, offset + length)
    offset += length
    return slice
  }
  const readLength = (additionalInfo: number): number => {
    if (additionalInfo < 24) return additionalInfo
    if (additionalInfo === 24) return readByte()
    if (additionalInfo === 25) {
      const bytes = readBytes(2)
      return (bytes[0]! << 8) | bytes[1]!
    }
    if (additionalInfo === 26) {
      const bytes = readBytes(4)
      return ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
    }
    throw new Error(`cbor_len_${additionalInfo}`)
  }
  const decodeValue = (): unknown => {
    const initial = readByte()
    const major = initial >> 5
    const additionalInfo = initial & 0x1f
    if (major === 0) return readLength(additionalInfo)
    if (major === 1) return -1 - readLength(additionalInfo)
    if (major === 2) return readBytes(readLength(additionalInfo))
    if (major === 3) return textDecoder.decode(readBytes(readLength(additionalInfo)))
    if (major === 4) {
      const count = readLength(additionalInfo)
      const list: unknown[] = []
      for (let index = 0; index < count; index += 1) list.push(decodeValue())
      return list
    }
    if (major === 5) {
      const count = readLength(additionalInfo)
      const map = new Map<unknown, unknown>()
      for (let index = 0; index < count; index += 1) {
        const key = decodeValue()
        const value = decodeValue()
        map.set(key, value)
      }
      return map
    }
    if (major === 7) {
      if (additionalInfo === 20) return false
      if (additionalInfo === 21) return true
      if (additionalInfo === 22) return null
      throw new Error(`cbor_simple_${additionalInfo}`)
    }
    throw new Error(`cbor_major_${major}`)
  }
  return decodeValue()
}

async function importCosePublicKey(
  coseMap: Map<unknown, unknown>
): Promise<{ algorithm: number; spkiBase64: string }> {
  const keyType = coseMap.get(1)
  const algorithm = coseMap.get(3)

  if (keyType === 2 && algorithm === COSE_ALG_ES256) {
    const curve = coseMap.get(-1)
    const coordX = coseMap.get(-2)
    const coordY = coseMap.get(-3)
    if (
      curve !== 1 ||
      !(coordX instanceof Uint8Array) ||
      !(coordY instanceof Uint8Array) ||
      coordX.length !== 32 ||
      coordY.length !== 32
    ) {
      throw new Error('webauthn_invalid_ec2_key')
    }
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: base64UrlEncode(coordX), y: base64UrlEncode(coordY) },
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['verify']
    )
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', cryptoKey))
    return { algorithm: COSE_ALG_ES256, spkiBase64: bytesToBase64(spki) }
  }

  if (keyType === 3 && algorithm === COSE_ALG_RS256) {
    const modulus = coseMap.get(-1)
    const exponent = coseMap.get(-2)
    if (!(modulus instanceof Uint8Array) || !(exponent instanceof Uint8Array)) {
      throw new Error('webauthn_invalid_rsa_key')
    }
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: base64UrlEncode(modulus), e: base64UrlEncode(exponent) },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      true,
      ['verify']
    )
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', cryptoKey))
    return { algorithm: COSE_ALG_RS256, spkiBase64: bytesToBase64(spki) }
  }

  throw new Error(`webauthn_unsupported_alg_${String(algorithm)}`)
}

function parseAuthenticatorData(data: unknown): {
  rpIdHash: Uint8Array
  flags: number
  signCount: number
  attestedCredentialData: { credentialId: Uint8Array; coseMap: Map<unknown, unknown> } | null
} {
  if (!(data instanceof Uint8Array) || data.length < 37) throw new Error('webauthn_authdata_short')
  const rpIdHash = data.slice(0, 32)
  const flags = data[32]!
  const signCount = new DataView(data.buffer, data.byteOffset + 33, 4).getUint32(0, false)
  let attestedCredentialData: { credentialId: Uint8Array; coseMap: Map<unknown, unknown> } | null = null
  if (flags & 0x40) {
    if (data.length < 55) throw new Error('webauthn_attested_short')
    const credentialIdLength = new DataView(data.buffer, data.byteOffset + 53, 2).getUint16(0, false)
    if (data.length < 55 + credentialIdLength) throw new Error('webauthn_cred_id_bounds')
    const credentialId = data.slice(55, 55 + credentialIdLength)
    const coseMap = decodeCbor(data.slice(55 + credentialIdLength))
    if (!(coseMap instanceof Map)) throw new Error('webauthn_cose_not_map')
    attestedCredentialData = { credentialId, coseMap }
  }
  return { rpIdHash, flags, signCount, attestedCredentialData }
}

function normalizeEcInt(bytes: Uint8Array, targetLength: number): Uint8Array {
  if (bytes.length === targetLength) return bytes
  if (bytes.length > targetLength) return bytes.slice(bytes.length - targetLength)
  const padded = new Uint8Array(targetLength)
  padded.set(bytes, targetLength - bytes.length)
  return padded
}

function derToRawEcdsaSignature(der: Uint8Array): Uint8Array<ArrayBuffer> {
  if (der[0] !== 0x30) throw new Error('webauthn_invalid_der')
  let offset = 2
  if (der[1]! & 0x80) offset += der[1]! & 0x7f
  if (der[offset] !== 0x02) throw new Error('webauthn_invalid_der_r')
  offset += 1
  const rLength = der[offset++]!
  const coordR = normalizeEcInt(der.slice(offset, offset + rLength), 32)
  offset += rLength
  if (der[offset] !== 0x02) throw new Error('webauthn_invalid_der_s')
  offset += 1
  const sLength = der[offset++]!
  const coordS = normalizeEcInt(der.slice(offset, offset + sLength), 32)
  const raw = new Uint8Array(64)
  raw.set(coordR, 0)
  raw.set(coordS, 32)
  return raw
}

interface RegistrationCredentialInput {
  id?: string
  rawId?: string
  type?: string
  response?: {
    clientDataJSON?: string
    attestationObject?: string
    transports?: unknown[]
  }
}

interface AssertionCredentialInput {
  id?: string
  rawId?: string
  type?: string
  response?: {
    clientDataJSON?: string
    authenticatorData?: string
    signature?: string
    userHandle?: string
  }
}

async function verifyWebAuthnRegistration(input: {
  response: RegistrationCredentialInput
  expectedChallenge: string
  expectedOrigin: string
  expectedRpId: string
}): Promise<{
  credentialId: string
  publicKeySpki: string
  algorithm: number
  signCount: number
  transports: string[]
}> {
  const { response, expectedChallenge, expectedOrigin, expectedRpId } = input
  if (!response || response.type !== 'public-key' || !response.response?.clientDataJSON || !response.response.attestationObject) {
    throw new Error('webauthn_invalid_credential')
  }
  const clientDataBytes = base64UrlDecode(response.response.clientDataJSON)
  const clientData = JSON.parse(textDecoder.decode(clientDataBytes)) as {
    type?: string
    challenge?: string
    origin?: string
    crossOrigin?: boolean
  }
  if (clientData.type !== 'webauthn.create') throw new Error('webauthn_type_mismatch')
  if (!timingSafeEqual(String(clientData.challenge || ''), expectedChallenge)) {
    throw new Error('webauthn_challenge_mismatch')
  }
  if (clientData.origin !== expectedOrigin) throw new Error('webauthn_origin_mismatch')
  if (clientData.crossOrigin === true) throw new Error('webauthn_cross_origin')

  const attestation = decodeCbor(base64UrlDecode(response.response.attestationObject))
  if (!(attestation instanceof Map)) throw new Error('webauthn_attestation_invalid')
  const parsed = parseAuthenticatorData(attestation.get('authData'))

  const expectedRpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(expectedRpId)))
  if (!constantTimeBytesEqual(parsed.rpIdHash, expectedRpIdHash)) throw new Error('webauthn_rpid_mismatch')
  if (!(parsed.flags & 0x01)) throw new Error('webauthn_up_required')
  if (!(parsed.flags & 0x04)) throw new Error('webauthn_uv_required')
  if (!parsed.attestedCredentialData) throw new Error('webauthn_missing_attested_cred')

  const credentialId = base64UrlEncode(parsed.attestedCredentialData.credentialId)
  if (response.id !== credentialId || response.rawId !== credentialId) {
    throw new Error('webauthn_cred_id_mismatch')
  }
  const { algorithm, spkiBase64 } = await importCosePublicKey(parsed.attestedCredentialData.coseMap)
  const transports = Array.isArray(response.response.transports)
    ? response.response.transports.filter((item): item is string => typeof item === 'string').slice(0, 6)
    : []
  return {
    credentialId,
    publicKeySpki: spkiBase64,
    algorithm,
    signCount: parsed.signCount,
    transports,
  }
}

async function verifyWebAuthnAuthentication(input: {
  response: AssertionCredentialInput
  expectedChallenge: string
  expectedOrigin: string
  expectedRpId: string
  storedPublicKeySpki: string
  storedAlgorithm: number
  storedSignCount: number
}): Promise<{ credentialId: string; newSignCount: number }> {
  const {
    response,
    expectedChallenge,
    expectedOrigin,
    expectedRpId,
    storedPublicKeySpki,
    storedAlgorithm,
    storedSignCount,
  } = input
  if (
    !response ||
    response.type !== 'public-key' ||
    !response.id ||
    response.rawId !== response.id ||
    !response.response?.clientDataJSON ||
    !response.response.authenticatorData ||
    !response.response.signature
  ) {
    throw new Error('webauthn_invalid_assertion')
  }

  const clientDataBytes = base64UrlDecode(response.response.clientDataJSON)
  const clientData = JSON.parse(textDecoder.decode(clientDataBytes)) as {
    type?: string
    challenge?: string
    origin?: string
    crossOrigin?: boolean
  }
  if (clientData.type !== 'webauthn.get') throw new Error('webauthn_type_mismatch')
  if (!timingSafeEqual(String(clientData.challenge || ''), expectedChallenge)) {
    throw new Error('webauthn_challenge_mismatch')
  }
  if (clientData.origin !== expectedOrigin) throw new Error('webauthn_origin_mismatch')
  if (clientData.crossOrigin === true) throw new Error('webauthn_cross_origin')

  const authDataBytes = base64UrlDecode(response.response.authenticatorData)
  const parsed = parseAuthenticatorData(authDataBytes)
  const expectedRpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(expectedRpId)))
  if (!constantTimeBytesEqual(parsed.rpIdHash, expectedRpIdHash)) throw new Error('webauthn_rpid_mismatch')
  if (!(parsed.flags & 0x01)) throw new Error('webauthn_up_required')
  if (!(parsed.flags & 0x04)) throw new Error('webauthn_uv_required')
  if (storedSignCount > 0 && parsed.signCount > 0 && parsed.signCount <= storedSignCount) {
    throw new Error('webauthn_sign_count_regression')
  }

  const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataBytes))
  const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length)
  signedData.set(authDataBytes, 0)
  signedData.set(clientDataHash, authDataBytes.length)

  const signatureBytes = base64UrlDecode(response.response.signature)
  const spkiBytes = base64ToBytes(storedPublicKeySpki)

  let cryptoKey: CryptoKey
  let verifyAlgorithm: AlgorithmIdentifier | RsaHashedImportParams | EcdsaParams
  let signatureForVerify: Uint8Array<ArrayBuffer> = signatureBytes

  if (storedAlgorithm === COSE_ALG_ES256) {
    cryptoKey = await crypto.subtle.importKey('spki', spkiBytes, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    verifyAlgorithm = { name: 'ECDSA', hash: 'SHA-256' }
    signatureForVerify = derToRawEcdsaSignature(signatureBytes)
  } else if (storedAlgorithm === COSE_ALG_RS256) {
    cryptoKey = await crypto.subtle.importKey('spki', spkiBytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    verifyAlgorithm = { name: 'RSASSA-PKCS1-v1_5' }
  } else {
    throw new Error('webauthn_unsupported_stored_alg')
  }

  const valid = await crypto.subtle.verify(verifyAlgorithm, cryptoKey, signatureForVerify, signedData)
  if (!valid) throw new Error('webauthn_bad_signature')

  return { credentialId: response.id, newSignCount: parsed.signCount }
}

// ── Cookie & Response Helpers ────────────────────────────────────────────────

function isHttpsRequest(request: Request): boolean {
  return new URL(request.url).protocol === 'https:'
}

function cookieNames(request: Request): { https: boolean; session: string; oidcTx: string } {
  const https = isHttpsRequest(request)
  return {
    https,
    session: https ? `__Host-${SESSION_COOKIE_BASE}` : SESSION_COOKIE_BASE,
    oidcTx: https ? `__Host-${OIDC_TX_COOKIE_BASE}` : OIDC_TX_COOKIE_BASE,
  }
}

function parseCookies(request: Request): Record<string, string> {
  const raw = request.headers.get('Cookie') || ''
  const out: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name) out[name] = value
  }
  return out
}

function serializeCookie(name: string, value: string, options: { maxAgeSec: number; https: boolean }): string {
  const parts = [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
  ]
  if (options.https) parts.push('Secure')
  return parts.join('; ')
}

function clearCookie(name: string, https: boolean): string {
  const parts = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  if (https) parts.push('Secure')
  return parts.join('; ')
}

type ExtraHeaderPair = readonly [string, string]

function jsonResponse(data: unknown, status = 200, extraHeaders: ExtraHeaderPair[] = []): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  for (const [name, value] of extraHeaders) {
    headers.append(name, value)
  }
  return new Response(JSON.stringify(data), { status, headers })
}

function redirectResponse(location: string, extraHeaders: ExtraHeaderPair[] = []): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'no-store',
  })
  for (const [name, value] of extraHeaders) {
    headers.append(name, value)
  }
  return new Response(null, { status: 302, headers })
}

function sanitizeSessionForClient(session: SessionClaims, method: SessionEnvelope['method']) {
  return {
    method,
    memberRef: session.memberRef ?? null,
    displayId: session.displayId ?? null,
    badgeTier: session.badgeTier ?? null,
    founder: Boolean(session.founder),
    group: session.group ?? null,
    passkeyCount: session.passkeyCount ?? 0,
    expiresAt: session.expiresAt ?? null,
    grant: session.grant
      ? {
          grants: Array.isArray(session.grant.grants) ? session.grant.grants : ['free_race'],
          maxRaces: session.grant.maxRaces ?? null,
          racesUsed: session.grant.racesUsed ?? 0,
        }
      : null,
  }
}

export function getHeartBadgeConfig(env: HeartbadgeEnv, request: Request): HeartbadgeConfig {
  const url = new URL(request.url)
  const origin = url.origin
  const rpIdHost = url.hostname.toLowerCase()
  const apiBase = (
    typeof env.HEARTBADGE_API_BASE === 'string' && env.HEARTBADGE_API_BASE.trim()
      ? env.HEARTBADGE_API_BASE.trim()
      : 'https://heartbadge.com'
  ).replace(/\/+$/g, '')
  const rpKey = typeof env.HEARTBADGE_RP_KEY === 'string' ? env.HEARTBADGE_RP_KEY.trim() : ''
  const rpId = typeof env.HEARTBADGE_RP_ID === 'string' && env.HEARTBADGE_RP_ID.trim()
    ? env.HEARTBADGE_RP_ID.trim()
    : 'hallucinate'
  const oidcClientId = typeof env.HEARTBADGE_OIDC_CLIENT_ID === 'string' ? env.HEARTBADGE_OIDC_CLIENT_ID.trim() : ''
  const oidcClientSecret = typeof env.HEARTBADGE_OIDC_CLIENT_SECRET === 'string'
    ? env.HEARTBADGE_OIDC_CLIENT_SECRET.trim()
    : ''
  const oidcRedirectUri = (
    typeof env.HEARTBADGE_OIDC_REDIRECT_URI === 'string' && env.HEARTBADGE_OIDC_REDIRECT_URI.trim()
  ) || `${origin}/api/heartbadge/oidc/callback`
  const testCodes = typeof env.HEARTBADGE_TEST_CODES === 'string'
    ? env.HEARTBADGE_TEST_CODES.split(',')
        .map(code => normalizeHeartCode(code))
        .filter(code => code.length === 8)
    : []

  return {
    origin,
    webauthnRpId: rpIdHost,
    apiBase,
    rpKey,
    rpId,
    heartcodeEnabled: Boolean(rpKey || testCodes.length > 0),
    passkeysEnabled: Boolean(env.PASSKEY_DB && rpKey),
    oidcClientId,
    oidcClientSecret,
    oidcRedirectUri,
    oidcEnabled: Boolean(oidcClientId && oidcClientSecret),
    testCodes,
  }
}

export function isHeartbadgeConfigured(env: HeartbadgeEnv): boolean {
  const hasRpKey = typeof env.HEARTBADGE_RP_KEY === 'string' && env.HEARTBADGE_RP_KEY.trim().length > 0
  const hasTestCodes = typeof env.HEARTBADGE_TEST_CODES === 'string' && env.HEARTBADGE_TEST_CODES.trim().length > 0
  const hasOidc = Boolean(env.HEARTBADGE_OIDC_CLIENT_ID?.trim() && env.HEARTBADGE_OIDC_CLIENT_SECRET?.trim())
  return hasRpKey || hasTestCodes || hasOidc
}

export async function readVerifiedHeartbadgeSession(
  request: Request,
  env: HeartbadgeEnv
): Promise<SessionEnvelope | null> {
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const raw = parseCookies(request)[names.session]
  if (!raw || !secret) return null
  return verifyEnvelope(raw, secret)
}

function matchesConfiguredTestCode(cfg: HeartbadgeConfig, code: string): string | null {
  const normalized = normalizeHeartCode(code)
  if (!normalized || cfg.testCodes.length === 0) return null
  for (const allowed of cfg.testCodes) {
    if (timingSafeEqual(normalized, allowed)) return allowed
  }
  return null
}

async function fetchOidcDiscovery(apiBase: string): Promise<OidcDiscoveryDoc> {
  const url = `${apiBase}/.well-known/openid-configuration`
  if (discoveryCache.url === url && discoveryCache.data && Date.now() < discoveryCache.expiresAt) {
    return discoveryCache.data
  }
  const response = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`oidc_discovery_failed_${response.status}`)
  const data = (await response.json()) as Partial<OidcDiscoveryDoc>
  if (!data?.issuer || !data?.authorization_endpoint || !data?.token_endpoint || !data?.jwks_uri) {
    throw new Error('oidc_discovery_incomplete')
  }
  const resolved: OidcDiscoveryDoc = {
    issuer: data.issuer,
    authorization_endpoint: data.authorization_endpoint,
    token_endpoint: data.token_endpoint,
    jwks_uri: data.jwks_uri,
  }
  discoveryCache = { url, data: resolved, expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS }
  return resolved
}

async function fetchJwks(jwksUri: string): Promise<JwksDoc> {
  if (jwksCache.url === jwksUri && jwksCache.data && Date.now() < jwksCache.expiresAt) {
    return jwksCache.data
  }
  const response = await fetch(jwksUri, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new Error(`jwks_fetch_failed_${response.status}`)
  const data = (await response.json()) as JwksDoc
  jwksCache = { url: jwksUri, data, expiresAt: Date.now() + JWKS_CACHE_TTL_MS }
  return data
}

async function readJsonBody<T = Record<string, unknown>>(request: Request): Promise<T> {
  try {
    const text = await request.text()
    if (!text || text.length > 32768) return {} as T
    return JSON.parse(text) as T
  } catch {
    return {} as T
  }
}

async function callHeartCodeRp<T = Record<string, unknown>>(
  cfg: HeartbadgeConfig,
  path: string,
  options: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}
): Promise<{ status: number; ok: boolean; data: T }> {
  const url = new URL(`${cfg.apiBase}${path}`)
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.rpKey}`,
    Accept: 'application/json',
  }
  const init: RequestInit = {
    method: options.method ?? 'POST',
    headers,
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const upstream = await fetch(url.toString(), init)
  const data = (await upstream.json().catch(() => ({}))) as T
  return { status: upstream.status, ok: upstream.ok, data }
}

async function mintHeartCodeSessionCookie(
  request: Request,
  env: HeartbadgeEnv,
  sessionClaims: SessionClaims & { sessionToken: string }
): Promise<ExtraHeaderPair> {
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const expMs = Date.parse(sessionClaims.expiresAt || '')
  const nowSec = Math.floor(Date.now() / 1000)
  const expSec = Number.isFinite(expMs) ? Math.floor(expMs / 1000) : nowSec + 3600
  const ttlSec = Math.max(60, Math.min(86400, expSec - nowSec))

  const signed = await signEnvelope(
    {
      v: 1,
      method: 'heartcode',
      sessionToken: sessionClaims.sessionToken,
      memberRef: sessionClaims.memberRef,
      displayId: sessionClaims.displayId ?? null,
      badgeTier: sessionClaims.badgeTier ?? null,
      founder: Boolean(sessionClaims.founder),
      group: sessionClaims.group ?? null,
      expiresAt: sessionClaims.expiresAt,
      grant: sessionClaims.grant ?? null,
      exp: expSec,
    },
    secret
  )
  return ['Set-Cookie', serializeCookie(names.session, signed, { maxAgeSec: ttlSec, https: names.https })]
}

async function mintPasskeySessionCookie(
  request: Request,
  env: HeartbadgeEnv,
  sessionClaims: SessionClaims,
  passkeyCount = 0
): Promise<ExtraHeaderPair> {
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const nowSec = Math.floor(Date.now() / 1000)
  const ttlSec = 24 * 3600
  const expSec = nowSec + ttlSec

  const signed = await signEnvelope(
    {
      v: 1,
      method: 'passkey',
      memberRef: sessionClaims.memberRef,
      displayId: sessionClaims.displayId ?? null,
      badgeTier: sessionClaims.badgeTier ?? null,
      founder: Boolean(sessionClaims.founder),
      group: sessionClaims.group ?? null,
      passkeyCount,
      expiresAt: new Date(expSec * 1000).toISOString(),
      grant: sessionClaims.grant ?? { grants: ['free_race'], maxRaces: null, racesUsed: 0 },
      exp: expSec,
    },
    secret
  )
  return ['Set-Cookie', serializeCookie(names.session, signed, { maxAgeSec: ttlSec, https: names.https })]
}

async function mintTestPassSessionCookie(
  request: Request,
  env: HeartbadgeEnv,
  matchedCode: string,
  racesUsed = 0
): Promise<{ payload: SessionEnvelope; cookieHeader: ExtraHeaderPair }> {
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const nowSec = Math.floor(Date.now() / 1000)
  const expSec = nowSec + 8 * 3600
  const codePrefix = matchedCode.slice(0, 4)
  const payload: SessionEnvelope = {
    v: 1,
    method: 'test_pass',
    testCode: matchedCode,
    memberRef: `tp_${codePrefix}`,
    displayId: `HB-TEST-${codePrefix}`,
    badgeTier: 'full',
    founder: false,
    group: null,
    expiresAt: new Date(expSec * 1000).toISOString(),
    grant: { grants: ['free_race'], maxRaces: null, racesUsed },
    exp: expSec,
  }
  const signed = await signEnvelope(payload, secret)
  return {
    payload,
    cookieHeader: ['Set-Cookie', serializeCookie(names.session, signed, { maxAgeSec: 8 * 3600, https: names.https })],
  }
}

async function issueChallenge(
  db: D1DatabaseLike,
  input: { kind: 'register' | 'login'; memberRef: string | null }
): Promise<string> {
  const challenge = randomToken(32)
  const challengeHash = await sha256Hex(challenge)
  const nowIso = new Date().toISOString()
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_SEC * 1000).toISOString()
  await db.prepare(`DELETE FROM webauthn_challenges WHERE expires_at <= ?`).bind(nowIso).run()
  await db
    .prepare(
      `INSERT INTO webauthn_challenges (challenge_hash, kind, member_ref, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(challengeHash, input.kind, input.memberRef, expiresAt, nowIso)
    .run()
  return challenge
}

async function consumeChallenge(
  db: D1DatabaseLike,
  input: { challenge: string; kind: 'register' | 'login'; memberRef?: string | null }
): Promise<boolean> {
  const challengeHash = await sha256Hex(input.challenge)
  const row = await db
    .prepare(`SELECT * FROM webauthn_challenges WHERE challenge_hash = ? AND kind = ? LIMIT 1`)
    .bind(challengeHash, input.kind)
    .first<{ challenge_hash: string; member_ref: string | null; expires_at: string }>()
  if (!row) return false
  await db.prepare(`DELETE FROM webauthn_challenges WHERE challenge_hash = ?`).bind(challengeHash).run()
  if (Date.now() >= Date.parse(row.expires_at || '')) return false
  if (input.memberRef !== undefined && row.member_ref !== input.memberRef) return false
  return true
}

async function listMemberPasskeys(db: D1DatabaseLike, memberRef: string): Promise<PasskeySummary[]> {
  const res = await db
    .prepare(
      `SELECT credential_id, device_label, created_at, last_used_at
         FROM game_passkeys
        WHERE member_ref = ?
        ORDER BY created_at DESC`
    )
    .bind(memberRef)
    .all<{
      credential_id: string
      device_label: string
      created_at: string
      last_used_at: string | null
    }>()
  return (res.results ?? []).map(row => ({
    id: row.credential_id,
    deviceLabel: row.device_label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }))
}

function buildRegistrationOptions(input: {
  cfg: HeartbadgeConfig
  memberRef: string
  displayId: string | null
  challenge: string
  excludeIds?: string[]
}) {
  const label = input.displayId || input.memberRef
  return {
    rp: { name: 'Hallucinate', id: input.cfg.webauthnRpId },
    user: {
      id: base64UrlEncode(utf8Bytes(input.memberRef)),
      name: `${label} · Hallucinate`,
      displayName: label,
    },
    challenge: input.challenge,
    pubKeyCredParams: [
      { type: 'public-key', alg: COSE_ALG_ES256 },
      { type: 'public-key', alg: COSE_ALG_RS256 },
    ],
    timeout: CHALLENGE_TTL_SEC * 1000,
    attestation: 'none',
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
    excludeCredentials: (input.excludeIds ?? []).map(id => ({ type: 'public-key', id })),
  }
}

// ── Route Handlers ───────────────────────────────────────────────────────────

interface UpstreamSessionResponse {
  ok?: boolean
  valid?: boolean
  reason?: string
  message?: string
  purpose?: string
  passkeyCount?: number
  state?: string
  session?: (SessionClaims & { sessionToken?: string }) | null
  error?: string
}

async function handleStatus(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const raw = parseCookies(request)[names.session]

  const basePayload = {
    ok: true,
    connected: false,
    session: null,
    capabilities: {
      heartcodeEnabled: cfg.heartcodeEnabled,
      passkeysEnabled: cfg.passkeysEnabled,
      oidcEnabled: cfg.oidcEnabled,
      heartbadgeOrigin: cfg.apiBase,
      rpId: cfg.rpId,
    },
  }

  if (!raw || !secret) return jsonResponse(basePayload)

  const envelope = await verifyEnvelope(raw, secret)
  if (!envelope) {
    return jsonResponse(basePayload, 200, [['Set-Cookie', clearCookie(names.session, names.https)]])
  }

  if (envelope.method === 'oidc') {
    return jsonResponse({
      ...basePayload,
      connected: true,
      session: sanitizeSessionForClient(envelope, 'oidc'),
    })
  }

  if (envelope.method === 'test_pass') {
    if (matchesConfiguredTestCode(cfg, envelope.testCode || '')) {
      return jsonResponse({
        ...basePayload,
        connected: true,
        session: sanitizeSessionForClient(envelope, 'test_pass'),
      })
    }
    return jsonResponse(
      { ...basePayload, reason: 'revoked' },
      200,
      [['Set-Cookie', clearCookie(names.session, names.https)]]
    )
  }

  if (envelope.method === 'passkey' && envelope.memberRef && cfg.rpKey) {
    try {
      const check = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/member-check', {
        method: 'POST',
        body: { memberRef: envelope.memberRef, consumeRace: false },
      })
      if (check.ok && check.data?.ok && check.data.valid && check.data.session) {
        const count = check.data.passkeyCount ?? envelope.passkeyCount ?? 0
        const refreshed = await mintPasskeySessionCookie(request, env, check.data.session, count)
        return jsonResponse(
          {
            ...basePayload,
            connected: true,
            session: sanitizeSessionForClient({ ...check.data.session, passkeyCount: count }, 'passkey'),
          },
          200,
          [refreshed]
        )
      }
      return jsonResponse(
        { ...basePayload, reason: check.data?.reason || 'disconnected' },
        200,
        [['Set-Cookie', clearCookie(names.session, names.https)]]
      )
    } catch {
      return jsonResponse({
        ...basePayload,
        connected: true,
        degraded: true,
        session: sanitizeSessionForClient(envelope, 'passkey'),
      })
    }
  }

  if (envelope.method === 'heartcode' && envelope.sessionToken && cfg.rpKey) {
    try {
      const check = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/session-check', {
        method: 'POST',
        body: { sessionToken: envelope.sessionToken, consumeRace: false },
      })
      if (check.ok && check.data?.ok && check.data.valid && check.data.session) {
        const sessionWithToken = {
          ...check.data.session,
          sessionToken: check.data.session.sessionToken || envelope.sessionToken,
        }
        const refreshedCookie = await mintHeartCodeSessionCookie(request, env, sessionWithToken)
        return jsonResponse(
          {
            ...basePayload,
            connected: true,
            session: sanitizeSessionForClient(sessionWithToken, 'heartcode'),
          },
          200,
          [refreshedCookie]
        )
      }
      return jsonResponse(
        { ...basePayload, reason: check.data?.reason || 'expired' },
        200,
        [['Set-Cookie', clearCookie(names.session, names.https)]]
      )
    } catch {
      return jsonResponse({
        ...basePayload,
        connected: true,
        degraded: true,
        session: sanitizeSessionForClient(envelope, 'heartcode'),
      })
    }
  }

  return jsonResponse(basePayload, 200, [['Set-Cookie', clearCookie(names.session, names.https)]])
}

async function handlePairStart(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.rpKey) {
    return jsonResponse({ ok: false, reason: 'not_configured', error: 'HeartCode pairing is not configured yet.' }, 503)
  }
  const body = await readJsonBody<{ fingerprint?: unknown; label?: unknown; maxRaces?: unknown }>(request)
  const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, 128) : ''
  if (!fingerprint) return jsonResponse({ ok: false, error: 'fingerprint is required.' }, 400)
  const label = typeof body.label === 'string' && body.label.trim()
    ? body.label.trim().slice(0, 80)
    : 'Hallucinate · Party Client'
  const payload: { fingerprint: string; label: string; maxRaces?: number } = { fingerprint, label }
  if (typeof body.maxRaces === 'number' && Number.isFinite(body.maxRaces)) {
    payload.maxRaces = Math.max(1, Math.min(20, Math.round(body.maxRaces)))
  }

  const upstream = await callHeartCodeRp(cfg, '/api/rp/heartcode/pair/start', { method: 'POST', body: payload })
  return jsonResponse(upstream.data, upstream.status)
}

async function handlePairPoll(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.rpKey) {
    return jsonResponse({ ok: false, reason: 'not_configured', error: 'HeartCode pairing is not configured yet.' }, 503)
  }
  const url = new URL(request.url)
  const claimId = (url.searchParams.get('claimId') || '').trim()
  const fingerprint = (url.searchParams.get('fingerprint') || '').trim()
  const code = (url.searchParams.get('code') || '').trim()
  if (!claimId || !fingerprint || !code) {
    return jsonResponse({ ok: false, error: 'claimId, fingerprint, and code are required.' }, 400)
  }

  const upstream = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/pair/poll', {
    method: 'GET',
    query: { claimId, fingerprint, code },
  })

  if (upstream.ok && upstream.data?.ok && upstream.data.state === 'redeemed' && upstream.data.session?.sessionToken) {
    const redeemedSession = { ...upstream.data.session, sessionToken: upstream.data.session.sessionToken }
    const cookieHeader = await mintHeartCodeSessionCookie(request, env, redeemedSession)
    return jsonResponse(
      {
        ok: true,
        state: 'redeemed',
        session: sanitizeSessionForClient(redeemedSession, 'heartcode'),
      },
      200,
      [cookieHeader]
    )
  }
  return jsonResponse(upstream.data, upstream.status)
}

async function handleRedeem(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.heartcodeEnabled) {
    return jsonResponse({ ok: false, reason: 'not_configured', message: 'HeartCode redemption is not configured yet.' }, 503)
  }
  const body = await readJsonBody<{ code?: unknown; fingerprint?: unknown }>(request)
  const code = typeof body.code === 'string' ? body.code : ''
  const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, 128) : ''
  if (!isWellFormedHeartCode(code)) {
    return jsonResponse(
      {
        ok: false,
        reason: 'not_found',
        message: 'Enter an 8-character HeartCode (format XXXX-XXXX; letters I, O and digits 0, 1 are never used).',
      },
      400
    )
  }
  if (!fingerprint) return jsonResponse({ ok: false, message: 'Device fingerprint is required.' }, 400)

  const matchedTestCode = matchesConfiguredTestCode(cfg, code)
  if (matchedTestCode) {
    const { payload, cookieHeader } = await mintTestPassSessionCookie(request, env, matchedTestCode, 0)
    return jsonResponse(
      {
        ok: true,
        session: sanitizeSessionForClient(payload, 'test_pass'),
      },
      200,
      [cookieHeader]
    )
  }

  if (!cfg.rpKey) {
    return jsonResponse({ ok: false, reason: 'not_configured', message: 'HeartCode redemption is not configured yet.' }, 503)
  }

  const upstream = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/redeem', {
    method: 'POST',
    body: { code: formatHeartCode(code), fingerprint },
  })

  if (upstream.ok && upstream.data?.ok && upstream.data.session?.sessionToken) {
    const redeemedSession = { ...upstream.data.session, sessionToken: upstream.data.session.sessionToken }
    const cookieHeader = await mintHeartCodeSessionCookie(request, env, redeemedSession)
    return jsonResponse(
      {
        ok: true,
        session: sanitizeSessionForClient(redeemedSession, 'heartcode'),
      },
      200,
      [cookieHeader]
    )
  }
  return jsonResponse(upstream.data, upstream.status)
}

async function handleEntryStart(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const envelope = await verifyEnvelope(parseCookies(request)[names.session], secret)

  if (!envelope) {
    return jsonResponse(
      { ok: true, valid: false, reason: 'not_connected', session: null },
      200,
      [['Set-Cookie', clearCookie(names.session, names.https)]]
    )
  }

  if (envelope.method === 'test_pass') {
    const matched = matchesConfiguredTestCode(cfg, envelope.testCode || '')
    if (!matched) {
      return jsonResponse(
        { ok: true, valid: false, reason: 'revoked', session: null },
        200,
        [['Set-Cookie', clearCookie(names.session, names.https)]]
      )
    }
    const nextUsed = (envelope.grant?.racesUsed || 0) + 1
    const { payload, cookieHeader } = await mintTestPassSessionCookie(request, env, matched, nextUsed)
    return jsonResponse(
      { ok: true, valid: true, reason: 'valid', session: sanitizeSessionForClient(payload, 'test_pass') },
      200,
      [cookieHeader]
    )
  }

  if (envelope.method === 'passkey' && envelope.memberRef && cfg.rpKey) {
    const check = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/member-check', {
      method: 'POST',
      body: { memberRef: envelope.memberRef, consumeRace: true },
    })
    if (check.ok && check.data?.ok && check.data.valid && check.data.session) {
      const count = check.data.passkeyCount ?? envelope.passkeyCount ?? 0
      const refreshed = await mintPasskeySessionCookie(request, env, check.data.session, count)
      return jsonResponse(
        {
          ok: true,
          valid: true,
          reason: 'valid',
          session: sanitizeSessionForClient({ ...check.data.session, passkeyCount: count }, 'passkey'),
        },
        200,
        [refreshed]
      )
    }
    const reason = check.data?.reason || 'disconnected'
    return jsonResponse(
      { ok: true, valid: false, reason, session: null },
      200,
      [['Set-Cookie', clearCookie(names.session, names.https)]]
    )
  }

  if (envelope.method === 'oidc') {
    if (envelope.memberRef && cfg.rpKey) {
      const check = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/member-check', {
        method: 'POST',
        body: { memberRef: envelope.memberRef, consumeRace: true },
      }).catch(() => null)
      if (check?.ok && check.data?.ok && check.data.valid === false && check.data.reason === 'disconnected') {
        return jsonResponse(
          { ok: true, valid: false, reason: 'disconnected', session: null },
          200,
          [['Set-Cookie', clearCookie(names.session, names.https)]]
        )
      }
    }
    const nextUsed = (envelope.grant?.racesUsed || 0) + 1
    const updated: SessionEnvelope = {
      ...envelope,
      grant: { grants: ['free_race'], maxRaces: null, racesUsed: nextUsed },
    }
    const remainingSec = Math.max(60, (envelope.exp || Math.floor(Date.now() / 1000) + 3600) - Math.floor(Date.now() / 1000))
    const signed = await signEnvelope(updated, secret)
    return jsonResponse(
      { ok: true, valid: true, reason: 'valid', session: sanitizeSessionForClient(updated, 'oidc') },
      200,
      [['Set-Cookie', serializeCookie(names.session, signed, { maxAgeSec: remainingSec, https: names.https })]]
    )
  }

  if (envelope.method === 'heartcode' && envelope.sessionToken && cfg.rpKey) {
    const check = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/session-check', {
      method: 'POST',
      body: { sessionToken: envelope.sessionToken, consumeRace: true },
    })
    if (check.ok && check.data?.ok && check.data.valid && check.data.session) {
      const sessionWithToken = {
        ...check.data.session,
        sessionToken: check.data.session.sessionToken || envelope.sessionToken,
      }
      const refreshedCookie = await mintHeartCodeSessionCookie(request, env, sessionWithToken)
      return jsonResponse(
        {
          ok: true,
          valid: true,
          reason: 'valid',
          session: sanitizeSessionForClient(sessionWithToken, 'heartcode'),
        },
        200,
        [refreshedCookie]
      )
    }
    const reason = check.data?.reason || 'expired'
    const extra: ExtraHeaderPair[] =
      reason === 'race_cap_reached' || reason === 'expired' || reason === 'revoked'
        ? [['Set-Cookie', clearCookie(names.session, names.https)]]
        : []
    return jsonResponse({ ok: true, valid: false, reason, session: null }, 200, extra)
  }

  return jsonResponse({ ok: true, valid: false, reason: 'not_connected', session: null })
}

// ── WebAuthn Level 3 Passkey Endpoints ───────────────────────────────────────

async function handlePasskeyHandoff(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys are not enabled on this host yet.' }, 503)
  }
  const body = await readJsonBody<{ handoffToken?: unknown }>(request)
  const handoffToken = typeof body.handoffToken === 'string' ? body.handoffToken.trim() : ''
  if (!handoffToken) {
    return jsonResponse({ ok: false, message: 'Missing passkey setup link token.' }, 400)
  }

  const upstream = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/handoff/consume', {
    method: 'POST',
    body: { handoffToken },
  })
  if (!upstream.ok || !upstream.data?.ok || !upstream.data.session?.memberRef) {
    return jsonResponse(
      {
        ok: false,
        reason: upstream.data?.reason || 'invalid',
        message: upstream.data?.message || 'Unable to verify passkey handoff.',
      },
      upstream.status || 400
    )
  }

  const { purpose, session } = upstream.data
  const memberRef = session.memberRef!
  const passkeys = await listMemberPasskeys(env.PASSKEY_DB, memberRef)
  const cookieHeader = await mintPasskeySessionCookie(request, env, session, passkeys.length)

  let registrationOptions = null
  if (purpose === 'enroll_passkey') {
    const challenge = await issueChallenge(env.PASSKEY_DB, { kind: 'register', memberRef })
    registrationOptions = buildRegistrationOptions({
      cfg,
      memberRef,
      displayId: session.displayId,
      challenge,
      excludeIds: passkeys.map(item => item.id),
    })
  }

  return jsonResponse(
    {
      ok: true,
      purpose,
      session: sanitizeSessionForClient({ ...session, passkeyCount: passkeys.length }, 'passkey'),
      passkeys,
      registrationOptions,
    },
    200,
    [cookieHeader]
  )
}

async function handlePasskeyRegisterStart(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys are unavailable.' }, 503)
  }
  const envelope = await readVerifiedHeartbadgeSession(request, env)
  if (!envelope?.memberRef) {
    return jsonResponse({ ok: false, message: 'Connect your HeartBadge first.' }, 401)
  }

  const passkeys = await listMemberPasskeys(env.PASSKEY_DB, envelope.memberRef)
  const challenge = await issueChallenge(env.PASSKEY_DB, { kind: 'register', memberRef: envelope.memberRef })
  const options = buildRegistrationOptions({
    cfg,
    memberRef: envelope.memberRef,
    displayId: envelope.displayId,
    challenge,
    excludeIds: passkeys.map(item => item.id),
  })
  return jsonResponse({ ok: true, options })
}

async function handlePasskeyRegisterFinish(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys are unavailable.' }, 503)
  }
  const envelope = await readVerifiedHeartbadgeSession(request, env)
  if (!envelope?.memberRef) {
    return jsonResponse({ ok: false, message: 'Your setup session expired. Start again from HeartDash.' }, 401)
  }

  const body = await readJsonBody<{
    credential?: RegistrationCredentialInput
    challenge?: unknown
    deviceLabel?: unknown
  }>(request)
  const credential = body.credential
  const challenge = typeof body.challenge === 'string' ? body.challenge.trim() : ''
  const deviceLabel = typeof body.deviceLabel === 'string' && body.deviceLabel.trim()
    ? body.deviceLabel.trim().slice(0, 64)
    : 'Personal device'

  if (!credential || !challenge) {
    return jsonResponse({ ok: false, message: 'Incomplete passkey response.' }, 400)
  }

  const challengeValid = await consumeChallenge(env.PASSKEY_DB, {
    challenge,
    kind: 'register',
    memberRef: envelope.memberRef,
  })
  if (!challengeValid) {
    return jsonResponse({ ok: false, message: 'Passkey setup challenge expired. Please try again.' }, 400)
  }

  try {
    const verified = await verifyWebAuthnRegistration({
      response: credential,
      expectedChallenge: challenge,
      expectedOrigin: cfg.origin,
      expectedRpId: cfg.webauthnRpId,
    })

    await env.PASSKEY_DB
      .prepare(
        `INSERT INTO game_passkeys
           (credential_id, member_ref, public_key_spki, algorithm, sign_count, device_label, transports_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(credential_id) DO UPDATE SET
           sign_count = excluded.sign_count,
           device_label = excluded.device_label`
      )
      .bind(
        verified.credentialId,
        envelope.memberRef,
        verified.publicKeySpki,
        verified.algorithm,
        verified.signCount,
        deviceLabel,
        JSON.stringify(verified.transports),
        new Date().toISOString()
      )
      .run()

    const passkeys = await listMemberPasskeys(env.PASSKEY_DB, envelope.memberRef)
    await callHeartCodeRp(cfg, '/api/rp/heartcode/passkey-sync', {
      method: 'POST',
      body: { memberRef: envelope.memberRef, passkeyCount: passkeys.length },
    }).catch(error => console.error('[heartbadge.passkey-sync]', error))

    const refreshed = await mintPasskeySessionCookie(request, env, envelope, passkeys.length)
    return jsonResponse(
      {
        ok: true,
        passkeys,
        passkeyCount: passkeys.length,
        session: sanitizeSessionForClient({ ...envelope, passkeyCount: passkeys.length }, 'passkey'),
      },
      200,
      [refreshed]
    )
  } catch (error) {
    return jsonResponse(
      {
        ok: false,
        message: error instanceof Error ? `Passkey verification failed (${error.message}).` : 'Passkey verification failed.',
      },
      400
    )
  }
}

async function handlePasskeyLoginStart(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys are unavailable.' }, 503)
  }
  const challenge = await issueChallenge(env.PASSKEY_DB, { kind: 'login', memberRef: null })
  return jsonResponse({
    ok: true,
    options: {
      rpId: cfg.webauthnRpId,
      challenge,
      allowCredentials: [],
      timeout: CHALLENGE_TTL_SEC * 1000,
      userVerification: 'required',
    },
  })
}

async function handlePasskeyLoginFinish(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys are unavailable.' }, 503)
  }
  const body = await readJsonBody<{ credential?: AssertionCredentialInput; challenge?: unknown }>(request)
  const credential = body.credential
  const challenge = typeof body.challenge === 'string' ? body.challenge.trim() : ''
  if (!credential?.id || !challenge) {
    return jsonResponse({ ok: false, message: 'Incomplete passkey sign-in response.' }, 400)
  }

  const challengeValid = await consumeChallenge(env.PASSKEY_DB, { challenge, kind: 'login' })
  if (!challengeValid) {
    return jsonResponse({ ok: false, message: 'Passkey sign-in expired. Tap Sign in with passkey again.' }, 400)
  }

  const stored = await env.PASSKEY_DB
    .prepare(`SELECT * FROM game_passkeys WHERE credential_id = ? LIMIT 1`)
    .bind(credential.id)
    .first<PasskeyRow>()

  if (!stored) {
    return jsonResponse(
      {
        ok: false,
        reason: 'not_found',
        message: 'That passkey is no longer registered for Hallucinate. Connect your HeartBadge to set up a fresh one.',
      },
      404
    )
  }

  try {
    const verified = await verifyWebAuthnAuthentication({
      response: credential,
      expectedChallenge: challenge,
      expectedOrigin: cfg.origin,
      expectedRpId: cfg.webauthnRpId,
      storedPublicKeySpki: stored.public_key_spki,
      storedAlgorithm: Number(stored.algorithm),
      storedSignCount: Number(stored.sign_count || 0),
    })

    await env.PASSKEY_DB
      .prepare(`UPDATE game_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?`)
      .bind(verified.newSignCount, new Date().toISOString(), stored.credential_id)
      .run()

    const memberCheck = await callHeartCodeRp<UpstreamSessionResponse>(cfg, '/api/rp/heartcode/member-check', {
      method: 'POST',
      body: { memberRef: stored.member_ref, consumeRace: false },
    })

    if (!memberCheck.ok || !memberCheck.data?.ok || !memberCheck.data.valid || !memberCheck.data.session) {
      const reason = memberCheck.data?.reason || 'disconnected'
      const message =
        reason === 'disconnected'
          ? 'Hallucinate was disconnected in HeartDash. Connect your HeartBadge again to enter.'
          : reason === 'badge_required'
            ? 'An active HeartBadge membership is required to enter Hallucinate.'
            : 'Unable to verify your HeartBadge eligibility right now.'
      return jsonResponse({ ok: false, reason, message }, 403)
    }

    const passkeys = await listMemberPasskeys(env.PASSKEY_DB, stored.member_ref)
    const cookieHeader = await mintPasskeySessionCookie(request, env, memberCheck.data.session, passkeys.length)
    return jsonResponse(
      {
        ok: true,
        session: sanitizeSessionForClient({ ...memberCheck.data.session, passkeyCount: passkeys.length }, 'passkey'),
      },
      200,
      [cookieHeader]
    )
  } catch (error) {
    return jsonResponse(
      {
        ok: false,
        message: error instanceof Error ? `Passkey sign-in failed (${error.message}).` : 'Passkey sign-in failed.',
      },
      401
    )
  }
}

async function handlePasskeyList(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) return jsonResponse({ ok: true, passkeys: [] })
  const envelope = await readVerifiedHeartbadgeSession(request, env)
  if (!envelope?.memberRef) return jsonResponse({ ok: false, message: 'Authentication required.' }, 401)
  const passkeys = await listMemberPasskeys(env.PASSKEY_DB, envelope.memberRef)
  return jsonResponse({ ok: true, passkeys })
}

async function handlePasskeyDelete(request: Request, env: HeartbadgeEnv, credentialId: string): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  if (!cfg.passkeysEnabled || !env.PASSKEY_DB) {
    return jsonResponse({ ok: false, message: 'Passkeys unavailable.' }, 503)
  }
  const envelope = await readVerifiedHeartbadgeSession(request, env)
  if (!envelope?.memberRef) return jsonResponse({ ok: false, message: 'Authentication required.' }, 401)

  await env.PASSKEY_DB
    .prepare(`DELETE FROM game_passkeys WHERE credential_id = ? AND member_ref = ?`)
    .bind(decodeURIComponent(credentialId), envelope.memberRef)
    .run()

  const passkeys = await listMemberPasskeys(env.PASSKEY_DB, envelope.memberRef)
  await callHeartCodeRp(cfg, '/api/rp/heartcode/passkey-sync', {
    method: 'POST',
    body: { memberRef: envelope.memberRef, passkeyCount: passkeys.length },
  }).catch(error => console.error('[heartbadge.passkey-sync]', error))

  return jsonResponse({ ok: true, passkeys, passkeyCount: passkeys.length })
}

// ── Optional Proof of Pulse OIDC Handlers ────────────────────────────────────

async function handleOidcStart(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  const secret = await deriveCookieSecret(env)
  if (!cfg.oidcEnabled || !secret) {
    return redirectResponse('/?hb_error=oidc_not_configured')
  }
  try {
    const discovery = await fetchOidcDiscovery(cfg.apiBase)
    const state = randomToken(24)
    const nonce = randomToken(24)
    const codeVerifier = randomToken(32)
    const codeChallenge = await sha256Base64Url(codeVerifier)

    const txToken = await signEnvelope(
      {
        state,
        nonce,
        codeVerifier,
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      secret
    )

    const names = cookieNames(request)
    const authorizeUrl = new URL(discovery.authorization_endpoint)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('client_id', cfg.oidcClientId)
    authorizeUrl.searchParams.set('redirect_uri', cfg.oidcRedirectUri)
    authorizeUrl.searchParams.set('scope', 'openid')
    authorizeUrl.searchParams.set('state', state)
    authorizeUrl.searchParams.set('nonce', nonce)
    authorizeUrl.searchParams.set('code_challenge', codeChallenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')

    return redirectResponse(authorizeUrl.toString(), [
      ['Set-Cookie', serializeCookie(names.oidcTx, txToken, { maxAgeSec: 600, https: names.https })],
    ])
  } catch (error) {
    console.error('[heartbadge.oidc.start]', error)
    return redirectResponse('/?hb_error=oidc_unavailable')
  }
}

async function handleOidcCallback(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  const secret = await deriveCookieSecret(env)
  const names = cookieNames(request)
  const clearTx: ExtraHeaderPair = ['Set-Cookie', clearCookie(names.oidcTx, names.https)]

  if (!cfg.oidcEnabled || !secret) {
    return redirectResponse('/?hb_error=oidc_not_configured', [clearTx])
  }

  const url = new URL(request.url)
  const errorParam = url.searchParams.get('error')
  if (errorParam) {
    return redirectResponse(`/?hb_error=${encodeURIComponent(errorParam)}`, [clearTx])
  }

  const code = url.searchParams.get('code') || ''
  const state = url.searchParams.get('state') || ''
  const tx = (await verifyEnvelope(parseCookies(request)[names.oidcTx], secret)) as
    | (SessionEnvelope & { state?: string; nonce?: string; codeVerifier?: string })
    | null

  if (!code || !state || !tx?.state || !timingSafeEqual(state, tx.state)) {
    return redirectResponse('/?hb_error=invalid_state', [clearTx])
  }

  try {
    const discovery = await fetchOidcDiscovery(cfg.apiBase)
    const basicAuth = btoa(`${cfg.oidcClientId}:${cfg.oidcClientSecret}`)
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: cfg.oidcRedirectUri,
      code_verifier: tx.codeVerifier || '',
    })

    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    })

    const tokenData = (await tokenRes.json().catch(() => ({}))) as { id_token?: string }
    if (!tokenRes.ok || !tokenData?.id_token) {
      return redirectResponse('/?hb_error=token_exchange_failed', [clearTx])
    }

    const jwks = await fetchJwks(discovery.jwks_uri)
    const claims = await verifyEd25519IdToken(tokenData.id_token, jwks, {
      issuer: discovery.issuer,
      audience: cfg.oidcClientId,
      nonce: tx.nonce || '',
    })

    const ttlSec = 8 * 3600
    const nowSec = Math.floor(Date.now() / 1000)
    const expSec = nowSec + ttlSec
    const subject = String(claims.sub)
    const sessionEnvelope: SessionEnvelope = {
      v: 1,
      method: 'oidc',
      memberRef: subject,
      displayId: `HB-${subject.slice(0, 6).toUpperCase()}`,
      badgeTier: null,
      founder: false,
      group: null,
      expiresAt: new Date(expSec * 1000).toISOString(),
      grant: { grants: ['free_race'], maxRaces: null, racesUsed: 0 },
      exp: expSec,
    }
    const signedSession = await signEnvelope(sessionEnvelope, secret)
    return redirectResponse('/?hb_connected=oidc', [
      clearTx,
      ['Set-Cookie', serializeCookie(names.session, signedSession, { maxAgeSec: ttlSec, https: names.https })],
    ])
  } catch (error) {
    console.error('[heartbadge.oidc.callback]', error)
    return redirectResponse('/?hb_error=verification_failed', [clearTx])
  }
}

async function handleLogout(request: Request): Promise<Response> {
  const names = cookieNames(request)
  return jsonResponse({ ok: true }, 200, [
    ['Set-Cookie', clearCookie(names.session, names.https)],
    ['Set-Cookie', clearCookie(names.oidcTx, names.https)],
  ])
}

async function handleHealth(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const cfg = getHeartBadgeConfig(env, request)
  const checks = {
    heartcodeRpKey: { configured: Boolean(cfg.rpKey), accepted: null as boolean | null },
    sessionSecret: { configured: Boolean(await deriveCookieSecret(env)) },
    passkeyDb: { configured: Boolean(env.PASSKEY_DB), reachable: null as boolean | null },
    oidc: { configured: cfg.oidcEnabled },
    testCodes: { count: cfg.testCodes.length },
    heartbadgeUpstream: { origin: cfg.apiBase, reachable: null as boolean | null },
  }

  if (cfg.rpKey) {
    try {
      const probe = await callHeartCodeRp(cfg, '/api/rp/heartcode/session-check', {
        method: 'POST',
        body: { sessionToken: 'hcs_health_probe_not_a_real_session', consumeRace: false },
      })
      checks.heartbadgeUpstream.reachable = probe.status !== 0 && probe.status < 500
      checks.heartcodeRpKey.accepted = probe.status !== 401
    } catch {
      checks.heartbadgeUpstream.reachable = false
    }
  }

  if (env.PASSKEY_DB) {
    try {
      await env.PASSKEY_DB.prepare('SELECT 1 AS ok').first()
      checks.passkeyDb.reachable = true
    } catch {
      checks.passkeyDb.reachable = false
    }
  }

  const ready =
    checks.sessionSecret.configured &&
    (checks.heartcodeRpKey.accepted === true || checks.testCodes.count > 0)

  return jsonResponse({
    ok: true,
    service: 'hallucinate-heartbadge-gate',
    ready,
    lanes: {
      qrPair: checks.heartcodeRpKey.accepted === true,
      heartcodePass: checks.heartcodeRpKey.accepted === true,
      passkey: checks.passkeyDb.reachable === true && checks.heartcodeRpKey.accepted === true,
      oidc: checks.oidc.configured,
      testPass: checks.testCodes.count > 0,
    },
    checks,
    checkedAt: new Date().toISOString(),
  })
}

export async function handleHeartbadgeRequest(request: Request, env: HeartbadgeEnv): Promise<Response> {
  const path = new URL(request.url).pathname

  if (request.method === 'GET' && path === '/api/heartbadge/status') {
    return handleStatus(request, env)
  }
  if (request.method === 'GET' && path === '/api/heartbadge/health') {
    return handleHealth(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/pair/start') {
    return handlePairStart(request, env)
  }
  if (request.method === 'GET' && path === '/api/heartbadge/pair/poll') {
    return handlePairPoll(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/redeem') {
    return handleRedeem(request, env)
  }
  if (request.method === 'POST' && (path === '/api/heartbadge/entry-start' || path === '/api/heartbadge/race-start')) {
    return handleEntryStart(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/passkey/handoff') {
    return handlePasskeyHandoff(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/passkey/register/start') {
    return handlePasskeyRegisterStart(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/passkey/register/finish') {
    return handlePasskeyRegisterFinish(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/passkey/login/start') {
    return handlePasskeyLoginStart(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/passkey/login/finish') {
    return handlePasskeyLoginFinish(request, env)
  }
  if (request.method === 'GET' && path === '/api/heartbadge/passkey/list') {
    return handlePasskeyList(request, env)
  }
  if (request.method === 'DELETE' && path.startsWith('/api/heartbadge/passkey/')) {
    const credentialId = path.slice('/api/heartbadge/passkey/'.length)
    if (credentialId) return handlePasskeyDelete(request, env, credentialId)
  }
  if (request.method === 'GET' && path === '/api/heartbadge/oidc/start') {
    return handleOidcStart(request, env)
  }
  if (request.method === 'GET' && path === '/api/heartbadge/oidc/callback') {
    return handleOidcCallback(request, env)
  }
  if (request.method === 'POST' && path === '/api/heartbadge/logout') {
    return handleLogout(request)
  }
  return jsonResponse({ ok: false, error: 'Not found.' }, 404)
}
