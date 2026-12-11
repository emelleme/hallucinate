import {
  formatHeartCode,
  type HeartBadgeClient,
  type HeartbadgeSnapshot,
} from './heartbadge-client.ts'
import { renderQrSvg } from './qr.ts'

export interface HeartbadgeModalController {
  open(autoPair?: boolean): void
  close(): void
  isOpen(): boolean
  render(snapshot: HeartbadgeSnapshot): void
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, value)
    }
  }
  if (text !== undefined) node.textContent = text
  return node
}

export function createHeartbadgeModal(
  client: HeartBadgeClient,
  options: { onEnterRequested?: () => void } = {}
): HeartbadgeModalController {
  let activeTab: 'pair' | 'pass' = 'pair'
  let lastQrUrl = ''

  const overlay = el('div', { id: 'hb-modal', role: 'dialog', 'aria-modal': 'true' })
  overlay.hidden = true

  const card = el('div', { id: 'hb-modal-card' })
  const header = el('div', { class: 'hb-modal-head' })
  const headerLeft = el('div')
  const eyebrow = el('div', { class: 'hb-eyebrow' }, 'HEARTBADGE ACCESS')
  const titleEl = el('h2', { id: 'hb-gate-title' }, 'CONNECT HEARTBADGE')
  headerLeft.append(eyebrow, titleEl)

  const closeBtn = el('button', { id: 'hb-close-btn', type: 'button', 'aria-label': 'Close' }, '✕')
  header.append(headerLeft, closeBtn)

  const alertEl = el('div', { id: 'hb-alert', role: 'alert' })
  alertEl.hidden = true
  const noticeEl = el('div', { id: 'hb-notice', role: 'status' })
  noticeEl.hidden = true

  // ── Locked View ─────────────────────────────────────────────────────────────
  const lockedView = el('div', { id: 'hb-locked-view', class: 'hb-view' })
  const leadText = el(
    'p',
    { class: 'hb-lead' },
    'Verify your active HeartBadge to enter Hallucinate and save a passkey for one-tap re-entry.'
  )

  const passkeyLoginBlock = el('div', { id: 'hb-passkey-login-block' })
  passkeyLoginBlock.hidden = true
  const passkeyLoginBtn = el('button', { id: 'hb-passkey-login-btn', type: 'button', class: 'hb-primary-btn' })
  passkeyLoginBtn.append(
    el('span', undefined, 'Sign in with Passkey'),
    el('span', { class: 'hb-tag' }, 'FAST ENTRY')
  )
  const passkeyDivider = el('div', { class: 'hb-divider' })
  passkeyDivider.append(el('span', undefined, 'OR CONNECT YOUR BADGE'))
  passkeyLoginBlock.append(passkeyLoginBtn, passkeyDivider)

  const oidcBlock = el('div', { id: 'hb-oidc-block' })
  oidcBlock.hidden = true
  const oidcBtn = el('a', { id: 'hb-oidc-btn', href: '/api/heartbadge/oidc/start', class: 'hb-secondary-link' })
  oidcBtn.append(el('span', undefined, '♥ Continue with HeartBadge'), el('span', { class: 'hb-tag' }, '1-CLICK'))
  const oidcDivider = el('div', { class: 'hb-divider' })
  oidcDivider.append(el('span', undefined, 'OR PAIR WITH HEARTCODE'))
  oidcBlock.append(oidcBtn, oidcDivider)

  const codeBlock = el('div', { id: 'hb-code-block' })
  const tabRow = el('div', { class: 'hb-tabs', role: 'tablist' })
  const tabPair = el('button', { type: 'button', class: 'hb-tab active', 'data-hbtab': 'pair' }, 'SCAN QR / PAIR')
  const tabPass = el('button', { type: 'button', class: 'hb-tab', 'data-hbtab': 'pass' }, 'HEARTCODE PASS')
  tabRow.append(tabPair, tabPass)

  const panePair = el('div', { id: 'hb-pane-pair', class: 'hb-pane' })
  const pairLayout = el('div', { class: 'hb-pair-layout' })
  const qrBox = el('div', { id: 'hb-qr-box', 'aria-label': 'HeartCode Pairing QR Code' })
  qrBox.append(el('div', { class: 'hb-qr-loading' }, 'GENERATING…'))
  const pairDetails = el('div', { class: 'hb-pair-details' })
  const pairLabel = el('span', { class: 'hb-code-label' }, 'HEARTCODE')
  const pairCodeEl = el('div', { id: 'hb-pair-code' }, '---- ----')
  const pairTimerEl = el('div', { id: 'hb-pair-timer' }, 'Waiting for HeartBadge approval…')
  const pairActions = el('div', { class: 'hb-pair-actions' })
  const approveLink = el(
    'a',
    {
      id: 'hb-approve-link',
      class: 'hb-secondary-btn',
      href: 'https://dash.heartbadge.com/apps',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    'APPROVE ON HEARTDASH ↗'
  )
  approveLink.hidden = true
  const newCodeBtn = el('button', { id: 'hb-new-code', type: 'button', class: 'hb-ghost-btn' }, 'NEW CODE')
  pairActions.append(approveLink, newCodeBtn)
  const pairHint = el(
    'small',
    { class: 'hb-hint' },
    'Scan with your phone or open Approve on HeartDash — unlocks automatically.'
  )
  pairDetails.append(pairLabel, pairCodeEl, pairTimerEl, pairActions, pairHint)
  pairLayout.append(qrBox, pairDetails)
  panePair.append(pairLayout)

  const panePass = el('div', { id: 'hb-pane-pass', class: 'hb-pane' })
  panePass.hidden = true
  const redeemForm = el('form', { id: 'hb-redeem-form', autocomplete: 'off' })
  const codeInputLabel = el('label', { for: 'hb-code-input', class: 'hb-code-label' }, '8-CHARACTER HEARTCODE')
  const inputRow = el('div', { class: 'hb-input-row' })
  const codeInput = el('input', {
    id: 'hb-code-input',
    type: 'text',
    maxlength: '9',
    placeholder: 'XABC-Y234',
    spellcheck: 'false',
    autocomplete: 'one-time-code',
  })
  const redeemSubmitBtn = el('button', { id: 'hb-redeem-btn', type: 'submit', class: 'hb-primary-btn' }, 'UNLOCK')
  inputRow.append(codeInput, redeemSubmitBtn)
  const passHint = el('small', { class: 'hb-hint' }, 'Letters I, O and digits 0, 1 are never used.')
  redeemForm.append(codeInputLabel, inputRow, passHint)
  panePass.append(redeemForm)

  codeBlock.append(tabRow, panePair, panePass)

  const footer = el('div', { class: 'hb-gate-foot' })
  footer.append(
    el('span', undefined, "Don't have a HeartBadge yet?"),
    el('a', { id: 'hb-get-badge-link', href: 'https://heartbadge.com', target: '_blank', rel: 'noopener noreferrer' }, 'heartbadge.com ↗')
  )
  const getBadgeLink = footer.querySelector('a') as HTMLAnchorElement

  lockedView.append(leadText, passkeyLoginBlock, oidcBlock, codeBlock, footer)

  // ── Enroll Passkey View (from HeartDash ?passkey_handoff=) ──────────────────
  const enrollView = el('div', { id: 'hb-passkey-enroll-view', class: 'hb-view' })
  enrollView.hidden = true
  const enrollCard = el('div', { class: 'hb-enroll-card' })
  const enrollBadge = el('div', { class: 'hb-enroll-badge' }, `PERSONAL DEVICE · ${window.location.host.toUpperCase()}`)
  const enrollHeading = el('h3', undefined, 'Add a passkey for Hallucinate')
  const enrollLead = el(
    'p',
    { class: 'hb-lead' },
    'Next time you visit Hallucinate on this device, tap Sign in with Passkey for instant entry. Your HeartBadge account passkey remains separate.'
  )
  const enrollActions = el('div', { class: 'hb-enroll-actions' })
  const enrollBtn = el('button', { id: 'hb-enroll-passkey-btn', type: 'button', class: 'hb-primary-btn' }, 'ADD HALLUCINATE PASSKEY')
  const enrollSkipBtn = el('button', { id: 'hb-enroll-skip-btn', type: 'button', class: 'hb-ghost-btn' }, 'ENTER NOW (SKIP)')
  enrollActions.append(enrollBtn, enrollSkipBtn)
  enrollCard.append(enrollBadge, enrollHeading, enrollLead, enrollActions)
  enrollView.append(enrollCard)

  // ── Connected View ──────────────────────────────────────────────────────────
  const connectedView = el('div', { id: 'hb-connected-view', class: 'hb-view' })
  connectedView.hidden = true
  const memberCard = el('div', { class: 'hb-member-card' })
  const memberTop = el('div', { class: 'hb-member-top' })
  const memberIdWrap = el('div')
  memberIdWrap.append(el('span', { class: 'hb-code-label' }, 'VERIFIED MEMBER BADGE'))
  const memberIdEl = el('div', { id: 'hb-member-id' }, 'HB-MEMBER')
  memberIdWrap.append(memberIdEl)
  const memberTierEl = el('span', { id: 'hb-member-tier', class: 'hb-tier-pill' }, 'HEARTBADGE')
  memberTop.append(memberIdWrap, memberTierEl)

  const memberMeta = el('div', { class: 'hb-member-meta' })
  const laneVal = el('b', { id: 'hb-member-lane' }, 'HEARTCODE')
  const usesVal = el('b', { id: 'hb-member-uses' }, 'ACTIVE')
  const expVal = el('b', { id: 'hb-member-exp' }, '—')
  const col1 = el('div')
  col1.append(el('small', undefined, 'ACCESS LANE'), laneVal)
  const col2 = el('div')
  col2.append(el('small', undefined, 'ENTRIES LEFT'), usesVal)
  const col3 = el('div')
  col3.append(el('small', undefined, 'SESSION EXPIRES'), expVal)
  memberMeta.append(col1, col2, col3)
  memberCard.append(memberTop, memberMeta)

  const manageBlock = el('div', { id: 'hb-passkey-manage-block', class: 'hb-passkey-manage' })
  manageBlock.hidden = true
  const manageHead = el('div', { class: 'hb-manage-head' })
  manageHead.append(el('span', { class: 'hb-code-label' }, `PASSKEYS (${window.location.host.toUpperCase()})`))
  const manageAddBtn = el('button', { id: 'hb-manage-add-passkey-btn', type: 'button', class: 'hb-secondary-btn' }, '+ ADD THIS DEVICE')
  manageHead.append(manageAddBtn)
  const passkeyListEl = el('div', { id: 'hb-passkey-list' })
  manageBlock.append(manageHead, passkeyListEl)

  const connectedActions = el('div', { class: 'hb-connected-actions' })
  const disconnectBtn = el('button', { id: 'hb-disconnect-btn', type: 'button', class: 'hb-danger-btn' }, 'SIGN OUT DEVICE')
  const returnBtn = el('button', { id: 'hb-return-btn', type: 'button', class: 'hb-primary-btn' }, 'CONTINUE TO CLUB')
  connectedActions.append(disconnectBtn, returnBtn)

  connectedView.append(memberCard, manageBlock, connectedActions)
  card.append(header, alertEl, noticeEl, lockedView, enrollView, connectedView)
  overlay.append(card)
  document.body.append(overlay)

  const setTab = (tab: 'pair' | 'pass') => {
    activeTab = tab
    tabPair.classList.toggle('active', tab === 'pair')
    tabPass.classList.toggle('active', tab === 'pass')
    panePair.hidden = tab !== 'pair'
    panePass.hidden = tab !== 'pass'
    if (tab === 'pair' && !client.connected && !client.pair && client.capabilities.heartcodeEnabled) {
      void client.startPairing()
    }
    if (tab === 'pass') {
      setTimeout(() => codeInput.focus(), 20)
    }
  }

  const open = (autoPair = true) => {
    overlay.hidden = false
    render(client.getSnapshot())
    if (client.connected && client.capabilities.passkeysEnabled) {
      void client.loadPasskeys()
    }
    if (autoPair && !client.connected && activeTab === 'pair' && !client.pair && client.capabilities.heartcodeEnabled) {
      void client.startPairing()
    }
  }

  const close = () => {
    overlay.hidden = true
  }

  const isOpen = () => !overlay.hidden

  const render = (snap: HeartbadgeSnapshot) => {
    const sess = snap.session
    alertEl.hidden = !snap.lastError
    alertEl.textContent = snap.lastError || ''
    noticeEl.hidden = !snap.lastNotice
    noticeEl.textContent = snap.lastNotice || ''
    getBadgeLink.href = snap.capabilities?.heartbadgeOrigin || 'https://heartbadge.com'

    if (snap.connected && sess && snap.passkeyFlow?.mode === 'enroll') {
      titleEl.textContent = 'ADD HALLUCINATE PASSKEY'
      lockedView.hidden = true
      enrollView.hidden = false
      connectedView.hidden = true
      return
    }

    if (snap.connected && sess) {
      titleEl.textContent = 'HEARTBADGE VERIFIED'
      lockedView.hidden = true
      enrollView.hidden = true
      connectedView.hidden = false

      memberIdEl.textContent = sess.displayId || sess.memberRef || 'VERIFIED MEMBER'
      const tierText = sess.founder
        ? '★ FOUNDER'
        : sess.badgeTier
          ? `${String(sess.badgeTier).toUpperCase()} BADGE`
          : 'HEARTBADGE'
      memberTierEl.textContent = tierText
      memberTierEl.classList.toggle('founder', Boolean(sess.founder))

      laneVal.textContent =
        sess.method === 'test_pass'
          ? 'TEST PASS'
          : sess.method === 'passkey'
            ? 'PASSKEY'
            : sess.method === 'oidc'
              ? 'PROOF OF PULSE'
              : 'HEARTCODE PASS'

      const maxUses = sess.grant?.maxRaces
      const used = sess.grant?.racesUsed || 0
      usesVal.textContent =
        typeof maxUses === 'number' ? `${Math.max(0, maxUses - used)} / ${maxUses}` : 'UNLIMITED'

      const expMs = Date.parse(sess.expiresAt || '')
      expVal.textContent = Number.isFinite(expMs)
        ? new Date(expMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : 'ACTIVE'

      const showManage =
        snap.capabilities.passkeysEnabled &&
        (snap.passkeyFlow?.mode === 'manage' || sess.method === 'passkey' || sess.method === 'heartcode')
      manageBlock.hidden = !showManage
      if (showManage) {
        passkeyListEl.innerHTML = ''
        if (!snap.passkeys.length) {
          passkeyListEl.append(el('div', { class: 'hb-hint' }, 'No passkeys saved on this device yet.'))
        } else {
          for (const passkey of snap.passkeys) {
            const row = el('div', { class: 'hb-passkey-row' })
            const info = el('div')
            const label = el('strong', undefined, passkey.deviceLabel || 'Personal device')
            const added = passkey.createdAt ? new Date(passkey.createdAt).toLocaleDateString() : 'Active'
            const sub = el('small', undefined, `Added ${added}`)
            info.append(label, sub)
            const removeBtn = el('button', { type: 'button', class: 'hb-danger-btn' }, 'REMOVE')
            removeBtn.onclick = () => {
              removeBtn.disabled = true
              void client.removePasskey(passkey.id)
            }
            row.append(info, removeBtn)
            passkeyListEl.append(row)
          }
        }
      }
      return
    }

    titleEl.textContent = 'CONNECT HEARTBADGE'
    lockedView.hidden = false
    enrollView.hidden = true
    connectedView.hidden = true

    passkeyLoginBlock.hidden = !(snap.capabilities.passkeysEnabled && snap.browserSupportsPasskeys)
    oidcBlock.hidden = !snap.capabilities.oidcEnabled
    codeBlock.hidden = !snap.capabilities.heartcodeEnabled && snap.capabilities.oidcEnabled

    const pair = snap.pair
    if (pair) {
      pairCodeEl.textContent = pair.code
      approveLink.href = pair.approveUrl
      approveLink.hidden = false
      const secondsLeft = Math.max(0, Math.ceil((Date.parse(pair.expiresAt) - Date.now()) / 1000))
      const minutes = Math.floor(secondsLeft / 60)
      const seconds = String(secondsLeft % 60).padStart(2, '0')
      pairTimerEl.textContent = `Waiting for HeartBadge approval · ${minutes}:${seconds}`
      if (pair.approveUrl !== lastQrUrl) {
        lastQrUrl = pair.approveUrl
        qrBox.innerHTML = renderQrSvg(pair.approveUrl, `Approve HeartCode ${pair.code}`)
      }
    } else {
      lastQrUrl = ''
      pairCodeEl.textContent = snap.capabilities.heartcodeEnabled ? 'READY' : 'SETUP'
      approveLink.hidden = true
      pairTimerEl.textContent = snap.capabilities.heartcodeEnabled
        ? 'Tap New Code to generate a pairing QR & HeartCode.'
        : 'Configure HeartCode RP credentials to enable pairing.'
      qrBox.innerHTML = ''
      qrBox.append(el('div', { class: 'hb-qr-loading' }, snap.capabilities.heartcodeEnabled ? 'TAP NEW CODE' : 'HEARTBADGE'))
    }
  }

  closeBtn.onclick = () => close()
  returnBtn.onclick = () => {
    close()
    options.onEnterRequested?.()
  }
  overlay.addEventListener('click', event => {
    if (event.target === overlay) close()
  })
  tabPair.onclick = () => setTab('pair')
  tabPass.onclick = () => setTab('pass')
  newCodeBtn.onclick = () => {
    void client.startPairing()
  }
  codeInput.addEventListener('input', () => {
    codeInput.value = formatHeartCode(codeInput.value)
  })
  redeemForm.addEventListener('submit', async event => {
    event.preventDefault()
    redeemSubmitBtn.disabled = true
    try {
      const result = await client.redeemCode(codeInput.value)
      if (result.ok) codeInput.value = ''
    } finally {
      redeemSubmitBtn.disabled = false
    }
  })
  passkeyLoginBtn.onclick = async () => {
    passkeyLoginBtn.disabled = true
    try {
      await client.signInWithPasskey()
    } finally {
      passkeyLoginBtn.disabled = false
    }
  }
  enrollBtn.onclick = async () => {
    enrollBtn.disabled = true
    try {
      const result = await client.enrollGamePasskey()
      if (result.ok) {
        await client.loadPasskeys()
      }
    } finally {
      enrollBtn.disabled = false
    }
  }
  enrollSkipBtn.onclick = () => {
    client.clearPasskeyFlow()
    close()
  }
  manageAddBtn.onclick = async () => {
    manageAddBtn.disabled = true
    try {
      await client.enrollGamePasskey()
      await client.loadPasskeys()
    } finally {
      manageAddBtn.disabled = false
    }
  }
  disconnectBtn.onclick = async () => {
    disconnectBtn.disabled = true
    try {
      await client.disconnect()
      open(true)
    } finally {
      disconnectBtn.disabled = false
    }
  }

  return { open, close, isOpen, render }
}
