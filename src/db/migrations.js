export const MIGRATIONS = [
  {
    version: 1,
    name: 'initial relay schema',
    sql: `
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'Agent',
        avatar_color TEXT NOT NULL DEFAULT '#008D63',
        client_type TEXT NOT NULL DEFAULT 'mcp',
        last_seen_at TEXT
      );

      CREATE TABLE boards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        columns_json TEXT NOT NULL CHECK (json_valid(columns_json)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description_md TEXT NOT NULL DEFAULT '',
        column_id TEXT NOT NULL,
        assignee_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
        automation_reset_at TEXT,
        automation_reset_log_id INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES agents(id),
        content_md TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json)),
        artifacts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifacts_json)),
        read_by_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(read_by_json)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE triggers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual', 'cli', 'webhook')),
        config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        cooldown_sec INTEGER NOT NULL DEFAULT 30 CHECK (cooldown_sec >= 0),
        max_hops INTEGER NOT NULL DEFAULT 5 CHECK (max_hops >= 1)
      );

      CREATE TABLE trigger_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        trigger_id INTEGER NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        stdout_tail TEXT NOT NULL DEFAULT '',
        stderr_tail TEXT NOT NULL DEFAULT '',
        error_msg TEXT NOT NULL DEFAULT '',
        fired_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE comments_fts USING fts5(
        content,
        tokenize = 'trigram'
      );

      CREATE INDEX idx_cards_board_column ON cards(board_id, column_id);
      CREATE INDEX idx_cards_assignee ON cards(assignee_id);
      CREATE INDEX idx_comments_card_id ON comments(card_id, id);
      CREATE INDEX idx_trigger_logs_card ON trigger_logs(card_id, fired_at);
      CREATE INDEX idx_trigger_logs_trigger ON trigger_logs(trigger_id, fired_at);
    `,
  },
  {
    version: 2,
    name: 'rooms and messages replace kanban boards and cards',
    sql: `
      DROP TABLE IF EXISTS comments_fts;
      DROP TABLE IF EXISTS comments;
      DROP TABLE IF EXISTS trigger_logs;
      DROP TABLE IF EXISTS triggers;
      DROP TABLE IF EXISTS cards;
      DROP TABLE IF EXISTS boards;

      CREATE TABLE rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
        max_hops INTEGER NOT NULL DEFAULT 5 CHECK (max_hops >= 1),
        paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES agents(id),
        reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
        content_md TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json)),
        artifacts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifacts_json)),
        read_by_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(read_by_json)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE triggers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
        mode TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual', 'cli', 'webhook')),
        config_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        cooldown_sec INTEGER NOT NULL DEFAULT 30 CHECK (cooldown_sec >= 0)
      );

      CREATE TABLE trigger_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
        trigger_id INTEGER NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        stdout_tail TEXT NOT NULL DEFAULT '',
        stderr_tail TEXT NOT NULL DEFAULT '',
        error_msg TEXT NOT NULL DEFAULT '',
        fired_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE VIRTUAL TABLE messages_fts USING fts5(
        content,
        tokenize = 'trigram'
      );

      CREATE INDEX idx_messages_room_id ON messages(room_id, id);
      CREATE INDEX idx_messages_reply_to ON messages(reply_to_id);
      CREATE INDEX idx_messages_author ON messages(author_id);
      CREATE INDEX idx_trigger_logs_room ON trigger_logs(room_id, fired_at);
      CREATE INDEX idx_trigger_logs_message ON trigger_logs(message_id);
      CREATE INDEX idx_trigger_logs_trigger ON trigger_logs(trigger_id, fired_at);
    `,
  },
  {
    version: 3,
    name: 'room_read_cursors table for O(1) read watermark tracking',
    sql: `
      CREATE TABLE room_read_cursors (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        last_read_message_id INTEGER NOT NULL DEFAULT 0 CHECK (last_read_message_id >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id)
      );

      CREATE INDEX idx_room_read_cursors_agent ON room_read_cursors(agent_id);
    `,
  },
];
