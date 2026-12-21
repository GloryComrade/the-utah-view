-- Tables from before the migrations, reconstructed from the Worker's queries.
-- For tests only; not the live definition (see backend/README.md).
CREATE TABLE stories (id TEXT PRIMARY KEY, title TEXT, author TEXT, region TEXT, status TEXT, summary TEXT, body TEXT, read_time TEXT, date TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), created_by TEXT, updated_by TEXT);
CREATE TABLE users (email TEXT PRIMARY KEY, role TEXT, name TEXT, granted_by TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE subscribers (email TEXT PRIMARY KEY, subscribed_at TEXT DEFAULT (datetime('now')));
CREATE TABLE site_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT, updated_by TEXT);
CREATE TABLE pages (slug TEXT PRIMARY KEY, title TEXT, subtitle TEXT, body TEXT, updated_at TEXT, updated_by TEXT);
CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT DEFAULT (datetime('now')), user_email TEXT, action TEXT, resource_type TEXT, resource_id TEXT, details TEXT, ip_address TEXT);
