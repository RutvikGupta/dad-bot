#!/usr/bin/env bash
# One-shot setup for GCP e2-micro Ubuntu 22.04 VM.
# Installs Node 20, creates app user. Idempotent.
set -euo pipefail

APP_USER="botuser"
APP_DIR="/opt/whatsapp-bot"

echo "==> apt update"
sudo apt-get update

echo "==> Install base tooling"
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y wget gnupg ca-certificates curl git

echo "==> Install Node.js 20 via NodeSource"
if ! command -v node >/dev/null 2>&1 || ! node --version | grep -q '^v20'; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "node $(node --version) already installed"
fi

echo "==> Enable 2 GB swap (the e2-micro has 1 GB of RAM)"
if ! sudo swapon --show | grep -q /swapfile; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
else
  echo "swap already configured"
fi

echo "==> Create app user and directory"
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  sudo useradd -r -m -s /bin/bash "$APP_USER"
fi
sudo mkdir -p "$APP_DIR"
sudo chown -R "$APP_USER:$APP_USER" "$APP_DIR"

echo "==> Done. node=$(node --version)"
