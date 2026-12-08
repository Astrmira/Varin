# UI Auth Module Documentation

The Host owns browser password sessions, passkeys and trusted-device authentication. Password,
passkey and pairing flows can issue a remote-client credential. The Host stores token hashes and
supports device revocation. [Security](../../../../../docs/security.md)
Password and tunnel login apply their configured attempt limits using the socket peer.

### Persistent browser devices on the dedicated external listener

A browser can pair through the dedicated external listener. The pairing link has a short-lived secret;
the user confirms connection on the pairing page. A successful pairing stores the browser credential
in a Secure, HttpOnly, SameSite cookie. Its lifetime follows the issued device's expiry and the browser's
cookie policy. Password or passkey sign-in can establish a temporary session. Device sign-out revokes
the paired credential. External access requires an authenticated session or paired device.

Browser-owned downloads, images and WebSockets use short-lived URL grants for the allowed routes.
The normal client bearer is kept out of those URLs. A device grant is checked against the issuing
client's current permissions and revocation state. [Authentication implementation](ui-auth.ts)

## Entrypoints and structure

| Responsibility | Entry |
| --- | --- |
| UI sessions and route authentication | [ui-auth.ts](ui-auth.ts) |
| Passkeys | [ui-passkeys.ts](ui-passkeys.ts) |
| Device credentials and revocation | [remote-clients.ts](../client-auth/remote-clients.ts) |
| Pairing | [pairing.ts](../client-auth/pairing.ts) |
| Principal identity | [principals.ts](principals.ts) |

## Public exports (ui-auth.js)

`createUiAuth` supplies session, passkey, WebSocket and request-authentication handlers.
[ui-auth.ts](ui-auth.ts) defines their current signatures.

## Public exports (ui-passkeys.js)

`createUiPasskeys` provides passkey registration, authentication, listing and revocation. A TLS
reverse proxy must pass the external host and scheme for WebAuthn origin validation.

## Stable authentication subjects

The Host assigns an authenticated principal to requests and conversation ownership. Password,
passkey and paired-device flows preserve the issuing subject. Thread and resource routes check access
against that authenticated scope. [Ownership resolver](../kernel/ownership-resolver.ts)

## Read-path authority and lifecycle

The Host maintains the trusted-device credential index and publishes changes after persistence.
Request authentication is shared within each request; device revocation updates later access.
