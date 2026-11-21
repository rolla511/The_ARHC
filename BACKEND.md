# The ARHC backend branch

This branch runs the Node API, PostgreSQL accounts, membership and coins, artist publishing, and artist live rooms. It keeps the new member pages and graphics out of the backend release. `npm start` enables split deployment and requires private `ARHC_MEMBER_ORIGIN` and `ARHC_MEMBER_GATEWAY_KEY` settings.

Use the existing Render database and PayPal environment. Set `ARHC_LIVEKIT_URL`, `ARHC_LIVEKIT_API_KEY`, and `ARHC_LIVEKIT_API_SECRET` privately when the streaming service is ready. Build and host the new member package separately. The backend holds the payment and media credentials. The member package uses only its gateway credential and session-scoped API calls.

Run the database suites with `ARHC_TEST_DATABASE_URL` pointing to an isolated PostgreSQL test database.
