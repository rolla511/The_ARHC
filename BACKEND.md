# The ARHC backend branch

The frontend calls the Node backend at its public API URL. The backend starts with `node arhc-server.mjs`; separate frontend hosting requires no deployment-mode flag, forwarding server, or shared gateway key. Any stale deployment-mode environment setting is ignored.

Member requests go from the frontend to the backend API using an individual sign-in session. The static frontend must use the updated `member-api.js` helper; it stores the user's returned session token and sends it as a Bearer credential. Account ownership, membership checks, and separate operator authorization remain enforced by the backend. Public HTML/media files already in this branch remain available, and private configuration, server source, and database files are not served.

Only the backend connects to PostgreSQL using the existing private `INTERNAL_DATABASE_URL` / `DATABASE_URL` configuration. This update changes neither database schema nor credentials and introduces no external database consumer.

Keep the existing Render database, PayPal, and optional LiveKit/Guide settings. The Render blueprint and example configuration specify PayPal sandbox; the live environment and a completed sandbox checkout still need verification. No payment is created by deployment tests. LiveKit credentials are required only for streaming, not ordinary startup.

Payment approval returns to the backend's `/payment-return.html`. The member completes payment verification from the original authenticated ARHC tab. This page is included in the backend release.

Validate with `npm run check:syntax` and `npm test`. Database suites use only an isolated `ARHC_TEST_DATABASE_URL`; never point test runs at production PostgreSQL. The backend deployment regression uses mocked account/payment dependencies and does not access the database or create payments.
