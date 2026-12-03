# Set xtrace, exit on error, & verbose mode
set -xev

sudo certbot certonly --standalone -d hardchats.com

# Create an NGINX config using tee
sudo tee /etc/nginx/sites-available/hardchats.com.conf << 'EOF'
# Per-IP limits. Add this host's own public IPs to the geo block if the phreak.ing PBX bridge runs here (each caller is a client)
geo $hardchats_exempt {
    default   0;
    127.0.0.1 1;
}
# IPv6 is limited per /64 (one end site), not per address. nginx prints IPv6 in lowercase and only compresses
# runs of 2+ zero groups, so a "::" inside the first four groups always covers the rest of the /64
map $remote_addr $hardchats_ip_key {
    ~^(?<a>[0-9a-f]+:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+):  $a;
    ~^(?<a>[0-9a-f]+:[0-9a-f]+:[0-9a-f]+)::            $a:0;
    ~^(?<a>[0-9a-f]+:[0-9a-f]+)::                      $a:0:0;
    ~^(?<a>[0-9a-f]+)::                                $a:0:0:0;
    ~^::                                               0:0:0:0;
    default                                            $remote_addr;
}
map $hardchats_exempt $hardchats_limit_key {
    0 $hardchats_ip_key;
    1 "";
}
limit_req_zone  $hardchats_limit_key zone=hardchats_ws:10m      rate=20r/m;
limit_req_zone  $hardchats_limit_key zone=hardchats_captcha:10m rate=10r/m;
limit_req_zone  $hardchats_limit_key zone=hardchats_leave:10m   rate=10r/m;
limit_conn_zone $hardchats_limit_key zone=hardchats_ws_conn:10m;
limit_conn_zone $hardchats_limit_key zone=hardchats_rtc_conn:10m;

server {
    listen 80;
    listen [::]:80;
    server_name hardchats.com;

    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name hardchats.com;

    ssl_certificate     /etc/letsencrypt/live/hardchats.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hardchats.com/privkey.pem;

    limit_req_status  429;
    limit_conn_status 429;

    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";

    location / {
        proxy_pass http://127.0.0.1:58080;
    }

    location = /ws {
        limit_req  zone=hardchats_ws burst=10 nodelay;
        limit_conn hardchats_ws_conn 5;
        proxy_pass http://127.0.0.1:58080;
    }

    location = /api/captcha {
        limit_req  zone=hardchats_captcha burst=10 nodelay;
        proxy_pass http://127.0.0.1:58080;
    }

    location = /api/leave {
        limit_req  zone=hardchats_leave burst=5 nodelay;
        proxy_pass http://127.0.0.1:58080;
    }

    # Only LiveKit's signaling is public, not its RoomService admin API
    location /livekit/rtc {
        limit_conn hardchats_rtc_conn 5;
        proxy_pass http://127.0.0.1:7880/rtc;
        proxy_read_timeout 3600s;
    }
}
EOF

# Link the config and reload NGINX
sudo ln -sf /etc/nginx/sites-available/hardchats.com.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx