# Veloria authentication backend

Implements the launcher's Milestone 1 authentication contract using Fastify, PostgreSQL, Argon2id password hashes, short-lived JWT access tokens, and rate-limited authentication routes.

## Local container setup

Create a `.env` file that is never committed:

```dotenv
POSTGRES_PASSWORD=<random database password>
JWT_SECRET=<random value of at least 32 characters>
```

Then run:

```powershell
docker compose up -d --build
```

The API binds to `127.0.0.1:8080` by default. Put it behind an HTTPS reverse proxy before making it public.

## Routes

- `GET /health`
- `POST /auth/register`
- `POST /auth/login`
- `GET /auth/me`
- `GET /launcher/news`
- `GET /server/status`

Registration requires a 3–24 character username containing letters, digits, or underscores and a password of at least 12 characters.
