#!/bin/bash
# Twiggy Genie — full EC2 bootstrap (Amazon Linux 2023, run as ec2-user).
#
# Usage:
#   ./ec2-setup.sh "<base64 of .env>"     # recommended — no secrets in the repo
#   ./ec2-setup.sh                        # falls back to .env.example (no LLM key)
#
# Installs Node 22 + git, clones the public repo, builds, wires systemd units
# for the server and the cloudflared tunnel, installs the `twiggy-url` helper,
# starts everything and prints the public URL.
set -euo pipefail

ENV_B64="${1:-}"
REPO="https://github.com/om-hiwarkhede/twiggy-genie.git"
APP_DIR="/opt/twiggy-genie"

echo "== 1. Base packages (git; curl/tar ship with AL2023) =="
command -v git >/dev/null 2>&1 || sudo dnf install -y git >/dev/null

echo "== 2. Node 22 (official binary) =="
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v22* ]]; then
  V=$(curl -fsSL https://nodejs.org/dist/index.json | grep -oE '"v22\.[0-9]+\.[0-9]+"' | head -1 | tr -d '"')
  echo "   installing Node $V"
  curl -fsSL "https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz" | sudo tar -xJ -C /usr/local --strip-components=1
  sudo ln -sf /usr/local/bin/node /usr/bin/node
fi
node -v

echo "== 3. Clone + build =="
sudo mkdir -p "$APP_DIR"
sudo chown ec2-user:ec2-user "$APP_DIR"
if [ ! -d "$APP_DIR/.git" ]; then
  git clone --depth 1 "$REPO" "$APP_DIR"
else
  git -C "$APP_DIR" pull --ff-only || true
fi
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build

echo "== 4. .env =="
if [ -n "$ENV_B64" ]; then
  echo "$ENV_B64" | base64 -d > .env
elif [ ! -f .env ]; then
  cp .env.example .env
  echo "   WARNING: using .env.example (no OPENROUTER_API_KEY — set one for the chat agent)"
fi
chmod 600 .env

echo "== 5. Service user + permissions =="
sudo useradd --system --home-dir "$APP_DIR" --shell /sbin/nologin twiggy 2>/dev/null || true
sudo mkdir -p "$APP_DIR/logs"
sudo chown -R ec2-user:ec2-user "$APP_DIR"
sudo chown twiggy:twiggy .env && sudo chmod 400 .env
sudo chown -R twiggy:twiggy "$APP_DIR/logs"

echo "== 6. systemd: twiggy-genie =="
sudo cp "$APP_DIR/deploy/twiggy-genie.service" /etc/systemd/system/twiggy-genie.service
sudo systemctl daemon-reload
sudo systemctl enable --now twiggy-genie
sleep 3
systemctl is-active --quiet twiggy-genie && echo "   server: active" || { echo "   server FAILED"; sudo journalctl -u twiggy-genie -n 30 --no-pager; exit 1; }
curl -s http://localhost:3000/health >/dev/null && echo "   health: ok" || { echo "   health check FAILED"; exit 1; }

echo "== 7. systemd: cloudflared tunnel (no inbound ports needed) =="
if [ ! -x /usr/local/bin/cloudflared ]; then
  sudo curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
  sudo chmod +x /usr/local/bin/cloudflared
fi
sudo tee /etc/systemd/system/cloudflared-twiggy.service >/dev/null <<'EOF'
[Unit]
Description=cloudflared quick tunnel (Twiggy Genie)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/cloudflared tunnel --url http://localhost:3000 --no-autoupdate
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo tee /usr/local/bin/twiggy-url >/dev/null <<'EOF'
#!/bin/bash
sudo journalctl -u cloudflared-twiggy --no-pager | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1
EOF
sudo chmod +x /usr/local/bin/twiggy-url
sudo systemctl daemon-reload
sudo systemctl enable --now cloudflared-twiggy
sleep 8

URL=$(twiggy-url || true)
if [ -z "$URL" ]; then
  echo "   tunnel not up yet (DNS can take a minute) — run 'twiggy-url' shortly"
else
  echo "   public URL: $URL"
fi

echo ""
echo "DONE."
echo "  MCP:          ${URL:-<run twiggy-url>}/mcp"
echo "  Web app:      ${URL:-<run twiggy-url>}/"
echo "  Token mint:   curl -s -X POST ${URL:-<url>}/api/eval/token -H 'Content-Type: application/json' -d '{\"diet\":\"veg\",\"allergens\":[],\"city\":\"Mumbai\",\"budget\":500}'"
