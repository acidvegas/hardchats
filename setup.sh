#!/bin/bash
# HARDCHATS WebRTC Voice/Video Server - Developed by acidvegas (https://github.com/acidvegas/hardchats)
# hardchats/setup.sh


# Load environment variables
[ -f .env ] && source .env || { echo "Error: .env file not found"; exit 1; }

# Exit on error & verbose mode (no xtrace: it would print the LiveKit secret and Zulip key)
set -ev

# Container name + local port (override to run a second copy, e.g. HC_NAME=hardchats-dev HC_PORT=58081)
HC_NAME=${HC_NAME:-hardchats}
HC_PORT=${HC_PORT:-58080}

# Build the hardchats image
docker build -t ${HC_NAME} .

# Remove existing containers if they exist
docker rm -f ${HC_NAME}-livekit 2>/dev/null || true
docker rm -f ${HC_NAME} 2>/dev/null || true

# Get public IPs
PUBLIC_IP=$(curl -4 -s https://maxmind.supernets.org/ | jq -rc .ip)
PUBLIC_IP6=$(curl -6 -s https://maxmind.supernets.org/ | jq -rc .ip)

# Copy just the hardchats.com certificate for LiveKit's TURN/TLS listener, readable only by its uid (the certbot deploy hook in the README keeps it fresh)
sudo install -D -o 10002 -g 10002 -m 0444 /etc/letsencrypt/live/hardchats.com/fullchain.pem certs/fullchain.pem
sudo install    -o 10002 -g 10002 -m 0400 /etc/letsencrypt/live/hardchats.com/privkey.pem   certs/privkey.pem

# Run the LiveKit SFU (media on UDP 7882 / TCP 7881, TURN/TLS on 5349, API on 7880 locally). Every port is above 1024, so it runs unprivileged
docker run -d \
  --name ${HC_NAME}-livekit \
  --restart unless-stopped \
  --network host \
  --user 10002:10002 --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --memory 1g --pids-limit 256 \
  -v "$PWD/certs:/certs:ro" \
  -e LIVEKIT_KEYS="${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}" \
  livekit/livekit-server:v1.13.11 \
  --config-body "$(sed "s/PUBLIC_IP6/${PUBLIC_IP6}/g; s/PUBLIC_IP/${PUBLIC_IP}/g" livekit.yaml)" \
  --node-ip ${PUBLIC_IP},${PUBLIC_IP6}

# NickServ password for the IRC bot, kept on the host so it survives rebuilds (the bot runs as uid 10001 and writes it after registering)
[ -f nickserv-hardchats.txt ] || { install -m 600 /dev/null nickserv-hardchats.txt && sudo chown 10001:10001 nickserv-hardchats.txt; }

# Run hardchats container
docker run -d --name ${HC_NAME} --restart unless-stopped --user 10001:10001 -p 127.0.0.1:${HC_PORT}:58080 \
  --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --memory 256m --pids-limit 128 \
  -e IRC_SERVER=${IRC_SERVER} \
  -e IRC_PORT=${IRC_PORT} \
  -e IRC_CHANNEL=${IRC_CHANNEL} \
  -e IRCBOT_ENABLED=${IRCBOT_ENABLED:-1} \
  -e DIAG_LOGS=${DIAG_LOGS:-0} \
  -e LOGIN_NOTICE="${LOGIN_NOTICE}" \
  -e LIVEKIT_URL=${LIVEKIT_URL} \
  -e LIVEKIT_API_URL=http://172.17.0.1:7880 \
  -e LIVEKIT_API_KEY=${LIVEKIT_API_KEY} \
  -e LIVEKIT_API_SECRET=${LIVEKIT_API_SECRET} \
  -e ZULIP_BOT_EMAIL=${ZULIP_BOT_EMAIL} \
  -e ZULIP_BOT_KEY=${ZULIP_BOT_KEY} \
  -v "$PWD/nickserv-hardchats.txt:/app/nickserv-hardchats.txt" \
  ${HC_NAME}
