#!/bin/sh
set -eu

: "${SUPABASE_URL:?SUPABASE_URL is required for the dashboard container}"
: "${SUPABASE_ANON_KEY:?SUPABASE_ANON_KEY is required for the dashboard container}"

cat > /usr/share/nginx/html/config.js <<EOF
window.__PIPELINE_CONFIG__ = {
  supabaseUrl: "${SUPABASE_URL}",
  supabaseAnonKey: "${SUPABASE_ANON_KEY}"
};
EOF
