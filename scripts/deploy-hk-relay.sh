#!/usr/bin/env bash
# 一键零依赖部署 dsh-relay 到香港/公网 Linux VPS（含自动 Node v22 LTS + Caddy HTTPS + 本机自动接入）
set -euo pipefail

usage() {
  cat <<'EOF'
用法:
  bash scripts/deploy-hk-relay.sh <ssh-target> [选项]

选项:
  --port=<number>       远端 Relay Hub 监听端口（默认 8780）
  --domain=<domain>     绑定自有域名启用 Caddy HTTPS（默认自动用 <ip-with-dashes>.sslip.io）
  --no-https            跳过 Caddy HTTPS，仅使用 http://<ip>:<port>
  --ssh-port=<number>   SSH 端口（默认 22）
  --local-port=<number> 本机 dsh-secretary 端口（默认 4330）
  --print-key           部署完成后打印 DSH_RELAY_KEY（默认不打印明文密钥）
  -h, --help            显示本帮助
EOF
}

if [ $# -lt 1 ]; then
  usage >&2
  exit 1
fi

SSH_TARGET=""
PORT=8780
DOMAIN=""
NO_HTTPS=0
SSH_PORT=22
LOCAL_PORT="${LOCAL_PORT:-4330}"
PRINT_KEY=0

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --no-https) NO_HTTPS=1 ;;
    --print-key) PRINT_KEY=1 ;;
    --port=*) PORT="${1#*=}" ;;
    --port) shift; PORT="${1:-}" ;;
    --domain=*) DOMAIN="${1#*=}" ;;
    --domain) shift; DOMAIN="${1:-}" ;;
    --ssh-port=*) SSH_PORT="${1#*=}" ;;
    --ssh-port) shift; SSH_PORT="${1:-}" ;;
    --local-port=*) LOCAL_PORT="${1#*=}" ;;
    --local-port) shift; LOCAL_PORT="${1:-}" ;;
    -*) echo "❌ 未知参数: $1" >&2; usage >&2; exit 1 ;;
    *)
      if [ -z "$SSH_TARGET" ]; then
        SSH_TARGET="$1"
      else
        echo "❌ 多余参数: $1" >&2; usage >&2; exit 1
      fi
      ;;
  esac
  shift
done

if [ -z "$SSH_TARGET" ]; then
  echo "❌ 请提供 <ssh-target>，例如 root@43.154.1.2" >&2
  exit 1
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "❌ 非法端口: $PORT" >&2; exit 1
fi
if ! [[ "$SSH_PORT" =~ ^[0-9]+$ ]] || [ "$SSH_PORT" -lt 1 ] || [ "$SSH_PORT" -gt 65535 ]; then
  echo "❌ 非法 SSH 端口: $SSH_PORT" >&2; exit 1
fi
if [ -n "$DOMAIN" ] && ! [[ "$DOMAIN" =~ ^[a-zA-Z0-9.-]+$ ]]; then
  echo "❌ 非法域名: $DOMAIN" >&2; exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ ! -f "$REPO_ROOT/app/dist/index.html" ]; then
  echo "🔨 未检测到 app/dist/index.html，正在执行 pnpm build:app ..." >&2
  (cd "$REPO_ROOT" && pnpm build:app)
fi
if [ ! -f "$REPO_ROOT/lib/relay.js" ]; then
  echo "🔨 未检测到 lib/relay.js，正在执行 pnpm build ..." >&2
  (cd "$REPO_ROOT" && pnpm build)
fi

TMP_STAGE="$(mktemp -d)"
trap 'rm -rf "$TMP_STAGE"' EXIT
cp "$REPO_ROOT/lib/relay.js" "$TMP_STAGE/relay.js"
cp -R "$REPO_ROOT/app/dist" "$TMP_STAGE/web"

SSH_OPTS=(-p "$SSH_PORT" -o ConnectTimeout=10)

echo "📦 正在上传单文件零依赖中继与前端资源 (~400KB) 至 $SSH_TARGET:/opt/dsh-relay/ ..." >&2
(cd "$TMP_STAGE" && tar czf - relay.js web) | ssh "${SSH_OPTS[@]}" "$SSH_TARGET" '
  set -eu
  SUDO=""
  if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi
  $SUDO mkdir -p /opt/dsh-relay
  $SUDO rm -rf /opt/dsh-relay/web
  $SUDO tar xzf - -C /opt/dsh-relay
'

echo "⚙️  正在远端配置 Node / systemd / HTTPS ..." >&2
cat <<'REMOTE_EOF' > "$TMP_STAGE/remote.sh"
set -euo pipefail

PORT="$1"
DOMAIN="$2"
NO_HTTPS="$3"

as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}

fetch_url() {
  local u="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 6 "$u"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- -T 6 "$u"
  else
    return 1
  fi
}

detect_public_ip() {
  local ip=""
  for url in "https://api.ipify.org" "https://ipv4.icanhazip.com" "https://ifconfig.me"; do
    ip="$(fetch_url "$url" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -n1 || true)"
  if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "$ip"
    return 0
  fi
  echo ""
}

ensure_node() {
  local candidate=""
  for c in "$(command -v node 2>/dev/null || true)" "/opt/dsh-relay/node/bin/node" "/usr/local/bin/node"; do
    if [ -n "$c" ] && [ -x "$c" ]; then
      local major
      major="$("$c" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
      if [ "$major" -ge 20 ] 2>/dev/null; then
        echo "$c"
        return 0
      fi
    fi
  done

  local arch
  case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) echo "❌ 不支持的 CPU 架构: $(uname -m)" >&2; return 1 ;;
  esac

  local node_ver="v22.14.0"
  local tarball="node-${node_ver}-linux-${arch}.tar.xz"
  local url="https://nodejs.org/dist/${node_ver}/${tarball}"
  echo "⬇️  未检测到 Node >= 20，正在下载官方 Node ${node_ver} (${arch}) ..." >&2
  local tmp_tar="/tmp/${tarball}"
  if command -v curl >/dev/null 2>&1; then
    curl -fSL "$url" -o "$tmp_tar"
  else
    wget -q "$url" -O "$tmp_tar"
  fi
  as_root rm -rf /opt/dsh-relay/node
  as_root mkdir -p /opt/dsh-relay/node
  as_root tar -xJf "$tmp_tar" -C /opt/dsh-relay/node --strip-components=1
  rm -f "$tmp_tar"
  echo "/opt/dsh-relay/node/bin/node"
}

NODE_BIN="$(ensure_node)"
PUBLIC_IP="$(detect_public_ip)"

ENV_FILE="/opt/dsh-relay/relay.env"
RELAY_KEY=""
if as_root test -f "$ENV_FILE"; then
  RELAY_KEY="$(as_root grep -E '^DSH_RELAY_KEY=' "$ENV_FILE" | head -n 1 | cut -d= -f2- | tr -d '\r\n"' || true)"
fi
if [ -z "$RELAY_KEY" ]; then
  if command -v openssl >/dev/null 2>&1; then
    RELAY_KEY="$(openssl rand -hex 32)"
  else
    RELAY_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  fi
fi

(
  as_root install -m 600 /dev/null "$ENV_FILE"
  printf 'DSH_RELAY_PORT=%s\nDSH_RELAY_HOST=0.0.0.0\nDSH_RELAY_WEB_DIR=/opt/dsh-relay/web\nDSH_RELAY_KEY=%s\n' \
    "$PORT" "$RELAY_KEY" | as_root tee "$ENV_FILE" >/dev/null
  as_root chmod 600 "$ENV_FILE"
)

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  as_root tee /etc/systemd/system/dsh-relay.service >/dev/null <<EOF
[Unit]
Description=DSH Secretary Relay Hub
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/dsh-relay
EnvironmentFile=/opt/dsh-relay/relay.env
ExecStart=${NODE_BIN} /opt/dsh-relay/relay.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  as_root systemctl daemon-reload
  as_root systemctl enable dsh-relay >/dev/null
  as_root systemctl restart dsh-relay
else
  if as_root test -f /opt/dsh-relay/relay.pid; then
    OLD_PID="$(as_root cat /opt/dsh-relay/relay.pid 2>/dev/null || true)"
    if [ -n "$OLD_PID" ]; then as_root kill "$OLD_PID" 2>/dev/null || true; fi
  fi
  as_root bash -c "set -a; . /opt/dsh-relay/relay.env; set +a; nohup '$NODE_BIN' /opt/dsh-relay/relay.js </dev/null >/opt/dsh-relay/relay.log 2>&1 & echo \$! > /opt/dsh-relay/relay.pid"
fi

READY=0
for _ in $(seq 1 15); do
  INFO_JSON="$("$NODE_BIN" -e "fetch('http://127.0.0.1:${PORT}/api/relay/info').then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))" 2>/dev/null || true)"
  if echo "$INFO_JSON" | grep -q '"isRelayHub":true'; then
    READY=1
    break
  fi
  sleep 0.4
done
if [ "$READY" -ne 1 ]; then
  echo "❌ dsh-relay 本地健康检查失败 (127.0.0.1:${PORT}/api/relay/info)" >&2
  exit 1
fi

TLS_DOMAIN="$DOMAIN"
if [ "$NO_HTTPS" -eq 0 ] && [ -z "$TLS_DOMAIN" ] && [ -n "$PUBLIC_IP" ]; then
  TLS_DOMAIN="${PUBLIC_IP//./-}.sslip.io"
fi

FINAL_URL="http://${PUBLIC_IP:-127.0.0.1}:${PORT}"
HTTPS_STATUS="disabled"
FALLBACK_NOTE=""

port_busy_other() {
  if command -v ss >/dev/null 2>&1; then
    local out
    out="$(ss -tlnp 2>/dev/null | grep -E ':(80|443)\s' || true)"
    if [ -n "$out" ] && ! echo "$out" | grep -qi 'caddy'; then
      return 0
    fi
  elif pgrep -x nginx >/dev/null 2>&1 || pgrep -x apache2 >/dev/null 2>&1 || pgrep -x httpd >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

install_caddy_if_needed() {
  if command -v caddy >/dev/null 2>&1; then return 0; fi
  echo "⬇️  正在尝试安装 Caddy 以启用自动 HTTPS ..." >&2
  if command -v apt-get >/dev/null 2>&1; then
    as_root apt-get update -qq >/dev/null 2>&1 || true
    if as_root DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy >/dev/null 2>&1; then
      return 0
    fi
  fi
  local arch
  case "$(uname -m)" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) return 1 ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    as_root curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=${arch}" -o /usr/local/bin/caddy 2>/dev/null && as_root chmod +x /usr/local/bin/caddy && return 0
  fi
  return 1
}

if [ "$NO_HTTPS" -eq 0 ] && [ -n "$TLS_DOMAIN" ]; then
  if port_busy_other; then
    HTTPS_STATUS="fallback"
    FALLBACK_NOTE="端口 80/443 已被其他 Web 服务占用，已自动回退 HTTP。如需 HTTPS 请在反代添加：
  ${TLS_DOMAIN} { reverse_proxy 127.0.0.1:${PORT} }  # (Caddy)
  location / { proxy_pass http://127.0.0.1:${PORT}; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection \"upgrade\"; }"
  elif install_caddy_if_needed; then
    as_root mkdir -p /etc/caddy
    CADDYFILE="/etc/caddy/Caddyfile"
    TMP_CADDY="/tmp/dsh-caddyfile.$$"
    if as_root test -f "$CADDYFILE"; then
      as_root awk '
        /# BEGIN DSH-RELAY/ { skip=1; next }
        /# END DSH-RELAY/ { skip=0; next }
        !skip { print }
      ' "$CADDYFILE" > "$TMP_CADDY"
    else
      : > "$TMP_CADDY"
    fi
    printf '\n# BEGIN DSH-RELAY\n%s {\n    reverse_proxy 127.0.0.1:%s\n}\n# END DSH-RELAY\n' "$TLS_DOMAIN" "$PORT" >> "$TMP_CADDY"
    as_root cp "$TMP_CADDY" "$CADDYFILE"
    rm -f "$TMP_CADDY"
    if as_root caddy validate --config "$CADDYFILE" >/dev/null 2>&1; then
      if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
        as_root systemctl enable --now caddy >/dev/null 2>&1 || true
        as_root systemctl reload caddy >/dev/null 2>&1 || as_root systemctl restart caddy >/dev/null 2>&1 || true
      else
        as_root caddy reload --config "$CADDYFILE" >/dev/null 2>&1 || as_root bash -c "nohup caddy run --config '$CADDYFILE' </dev/null >/opt/dsh-relay/caddy.log 2>&1 &"
      fi
      FINAL_URL="https://${TLS_DOMAIN}"
      HTTPS_STATUS="caddy"
    else
      HTTPS_STATUS="fallback"
      FALLBACK_NOTE="Caddyfile 校验未通过，已回退 HTTP。可用以下 3 行配置手动反代：
  ${TLS_DOMAIN} {
      reverse_proxy 127.0.0.1:${PORT}
  }"
    fi
  else
    HTTPS_STATUS="fallback"
    FALLBACK_NOTE="未能自动安装 Caddy，已回退 HTTP。如需 HTTPS 请在反代添加：
  ${TLS_DOMAIN} {
      reverse_proxy 127.0.0.1:${PORT}
  }"
  fi
fi

printf 'DSH_RESULT_URL=%s\n' "$FINAL_URL"
printf 'DSH_RESULT_KEY=%s\n' "$RELAY_KEY"
printf 'DSH_RESULT_HTTPS=%s\n' "$HTTPS_STATUS"
if [ -n "$FALLBACK_NOTE" ]; then
  printf 'DSH_RESULT_NOTE_B64=%s\n' "$(printf '%s' "$FALLBACK_NOTE" | base64 | tr -d '\n')"
fi
REMOTE_EOF
REMOTE_OUT="$(ssh "${SSH_OPTS[@]}" "$SSH_TARGET" bash -s -- "$PORT" "$DOMAIN" "$NO_HTTPS" < "$TMP_STAGE/remote.sh")"

FINAL_URL="$(printf '%s\n' "$REMOTE_OUT" | sed -n 's/^DSH_RESULT_URL=//p' | head -n 1)"
RELAY_KEY="$(printf '%s\n' "$REMOTE_OUT" | sed -n 's/^DSH_RESULT_KEY=//p' | head -n 1)"
HTTPS_STATUS="$(printf '%s\n' "$REMOTE_OUT" | sed -n 's/^DSH_RESULT_HTTPS=//p' | head -n 1)"
NOTE_B64="$(printf '%s\n' "$REMOTE_OUT" | sed -n 's/^DSH_RESULT_NOTE_B64=//p' | head -n 1)"

if [ -z "$FINAL_URL" ] || [ -z "$RELAY_KEY" ]; then
  echo "❌ 远端部署结果解析失败" >&2
  exit 1
fi

if [ "$HTTPS_STATUS" = "fallback" ] && [ -n "$NOTE_B64" ]; then
  echo "⚠️  $(printf '%s' "$NOTE_B64" | base64 --decode 2>/dev/null || printf '%s' "$NOTE_B64" | base64 -D 2>/dev/null || true)" >&2
fi

LOCAL_API="http://127.0.0.1:${LOCAL_PORT}"
if curl -fsS --max-time 2 "${LOCAL_API}/api/mobile/status" >/dev/null 2>&1; then
  if DSH_TMP_URL="$FINAL_URL" DSH_TMP_KEY="$RELAY_KEY" node -e "
    process.stdout.write(JSON.stringify({
      enabled: true,
      relayUrl: process.env.DSH_TMP_URL,
      relayKey: process.env.DSH_TMP_KEY,
      autoPair: true
    }));
  " | curl -fsS --max-time 10 -X POST "${LOCAL_API}/api/mobile/relay" -H 'Content-Type: application/json' --data-binary @- >/dev/null; then
    echo "✅ 本机已自动接入香港中继！手机浏览器打开: ${FINAL_URL}（点击安装到桌面，用内置扫一扫配对多机）"
  else
    echo "⚠️  本机 dsh-secretary 自动接入香港中继失败，请检查 ${LOCAL_API} 状态。中继地址: ${FINAL_URL}" >&2
  fi
else
  echo "✅ 香港中继部署成功！访问地址: ${FINAL_URL}（本机 ${LOCAL_API} 未运行，未自动接入）"
fi

if [ "$PRINT_KEY" -eq 1 ]; then
  echo "DSH_RELAY_KEY=${RELAY_KEY}"
fi
