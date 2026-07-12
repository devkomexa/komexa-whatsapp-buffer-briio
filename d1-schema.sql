-- Schema do Cloudflare D1 SQL para buffer de mensagens offline
CREATE TABLE IF NOT EXISTS buffered_webhooks (
  id TEXT PRIMARY KEY,
  pathname TEXT NOT NULL,
  search TEXT NOT NULL,
  headers TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
