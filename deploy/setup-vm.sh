#!/usr/bin/env bash
# One-shot setup for GCP e2-micro Ubuntu 22.04 VM.
# Installs Node 20, Google Chrome, creates app user. Idempotent.
set -euo pipefail

APP_USER="botuser"
APP_DIR="/opt/whatsapp-bot"

echo "==> apt update"
sudo apt-get update

echo "==> Install base tooling"
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y wget gnupg ca-certificates curl git fonts-liberation

echo "==> Install Google Chrome stable (fast apt package; not snap chromium)"
if ! command -v google-chrome >/dev/null 2>&1; then
  wget -qO- https://dl.google.com/linux/linux_signing_key.pub | sudo gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" | sudo tee /etc/apt/sources.list.d/google-chrome.list
  sudo apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y google-chrome-stable
else
  echo "google-chrome already installed: $(google-chrome --version)"
fi

echo "==> Install Node.js 20 via NodeSource"
if ! command -v node >/dev/null 2>&1 || ! node --version | grep -q '^v20'; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "node $(node --version) already installed"
fi

echo "==> Enable 2 GB swap (critical for e2-micro 1 GB + Chromium)"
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

echo "==> Done. google-chrome=$(command -v google-chrome), node=$(node --version)"
