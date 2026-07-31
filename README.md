# Veloria Skyrim Launcher

The Milestone 1 desktop launcher for the Kingdom of Veloria Skyrim roleplay project. It provides the secure Electron foundation for account sign-in, remembered sessions, API configuration, Skyrim executable selection, and launching after authentication.

The news and server-status areas intentionally contain placeholders until their backend endpoints are available.

## Requirements

- Windows 10 or newer
- Node.js 20 LTS or newer
- A legally owned installation of Skyrim Special Edition

## Local setup

```powershell
npm install
npm start
```

The launcher defaults to the live backend at `https://api.kingdomsofveloria.com`. Remote services must use HTTPS; plain HTTP is accepted only for `localhost` or `127.0.0.1` during development. Use **Browse** to select the local Skyrim executable.

## Validation and packaging

```powershell
npm run check
npm run build
```

`npm run build` creates an unpacked application under `dist/`. Run `npm run dist` to create the Windows NSIS installer.

## Security model

- Renderer code has no Node.js access.
- `contextIsolation` and Electron sandboxing are enabled.
- A narrow preload bridge exposes only settings, session, file-picker, and launch operations.
- Remembered access tokens are encrypted with Electron `safeStorage`; passwords are never persisted.
- External navigation is denied inside the launcher and HTTPS registration pages open in the system browser.
- Content Security Policy blocks inline scripts and unapproved resource types.
- The main process verifies authentication and the selected `.exe` before launching.

Do not put API keys, passwords, signing certificates, or production secrets in this repository. The launcher is public client software and cannot safely contain shared secrets.

## Backend authentication API contract

The configurable base URL is prepended to the paths below. Errors should use the same generic message for unknown accounts and incorrect passwords, and authentication endpoints should be rate-limited.

### `POST /auth/login`

Request:

```json
{
  "identity": "player@example.com",
  "password": "user-entered-password"
}
```

Successful response (`200`):

```json
{
  "accessToken": "short-lived-bearer-token",
  "account": {
    "id": "account-id",
    "username": "PlayerName",
    "role": "player"
  }
}
```

Authentication failure (`401` or `403`):

```json
{ "message": "Unable to sign in with those credentials." }
```

### `GET /auth/me`

Header: `Authorization: Bearer <accessToken>`

Successful response (`200`):

```json
{
  "account": {
    "id": "account-id",
    "username": "PlayerName",
    "role": "player"
  }
}
```

Return `401` when the token is expired or invalid. Tokens should be short-lived. A later milestone can add rotating refresh credentials and one-time game tickets.

### Registration

The **Create an account** button opens `<baseUrl>/register` in the default browser. This keeps account creation on the existing website and makes its endpoint configurable without embedding website credentials in the launcher.

## Planned backend placeholders

Future versions can replace the static UI with:

- `GET /launcher/news`
- `GET /server/status` returning availability and player count
- `POST /auth/game-ticket` returning a short-lived, one-time SkyMP connection ticket
