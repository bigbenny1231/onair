# Caddy with per-address rate limiting (P5-05): stock Caddy has no rate_limit directive. Built from the official builder image
# with xcaddy; the final image is the official Caddy image (same digest as before) with the custom binary copied over it.
# Pins: base images by digest, Caddy by version, the module by tag. `docker compose build caddy` builds it.
FROM caddy:2.11.9-builder@sha256:cda07fe9d82728c7ac44d844306d435e98131423dc7b114f05a8a8ecfff94707 AS builder
RUN xcaddy build v2.11.9 --with github.com/mholt/caddy-ratelimit@v0.1.0 --output /usr/bin/caddy

FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
